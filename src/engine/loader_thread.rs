use super::{
    bootstrap, caught, event_loop, internal, loader, Engine, EngineError, EngineOptions, Format,
    Shared, Startup,
};
use rquickjs::{Ctx, Exception, Function, Module, Promise};
use std::rc::Rc;
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread::{self, JoinHandle};

type Reply = Result<Option<String>, String>;
struct Request {
    operation: &'static str,
    name: String,
    base: String,
    reply: Sender<Reply>,
}

pub(super) struct LoaderThread {
    requests: Option<Sender<Request>>,
    thread: Option<JoinHandle<()>>,
}
impl Drop for LoaderThread {
    fn drop(&mut self) {
        self.requests.take();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}
impl LoaderThread {
    pub(super) fn start(
        ctx: &Ctx,
        options: &Startup,
        program: String,
    ) -> Result<Self, EngineError> {
        let mut startup = options.clone();
        let njc = super::bytecode::DiskModules::inherit(ctx);
        let packages = ctx
            .userdata::<super::packages::Packages>()
            .map(|v| (*v).clone());
        let names = std::mem::take(&mut startup.loaders);
        startup.require.clear();
        startup.import.clear();
        startup.inline_args.clear();
        startup.inline_source = None;
        startup.inline_builtins = false;
        startup.internal_loader = true;
        let (tx, rx) = mpsc::channel();
        let (ready, status) = mpsc::channel();
        let handle = thread::Builder::new()
            .name("nanojs-loader".into())
            .stack_size(8 * 1024 * 1024)
            .spawn(move || {
                if let Err(error) = serve(program, startup, packages, njc, names, rx, &ready) {
                    let _ = ready.send(Err(error));
                }
            })
            .map_err(|err| EngineError::new(err.to_string()))?;
        let thread = Self {
            requests: Some(tx),
            thread: Some(handle),
        };
        status
            .recv()
            .map_err(|_| EngineError::new("loader exited during initialization"))??;
        Ok(thread)
    }
    fn call(
        &self,
        ctx: &Ctx,
        operation: &'static str,
        name: &str,
        base: &str,
    ) -> rquickjs::Result<Option<String>> {
        let (reply, rx) = mpsc::channel();
        let closed = || Exception::throw_message(ctx, "loader thread exited");
        self.requests
            .as_ref()
            .unwrap()
            .send(Request {
                operation,
                name: name.into(),
                base: base.into(),
                reply,
            })
            .map_err(|_| closed())?;
        rx.recv()
            .map_err(|_| closed())?
            .map_err(|message| Exception::throw_message(ctx, &message))
    }
}

// Only owned strings cross the synchronous QuickJS loader boundary.
pub(super) fn call(
    ctx: &Ctx,
    operation: &'static str,
    name: &str,
    base: &str,
) -> rquickjs::Result<Option<String>> {
    let Some(data) = ctx.userdata::<crate::native::SharedData>() else {
        return Ok(None);
    };
    let Some(thread) = data.0.loader.get() else {
        return Ok(None);
    };
    thread.call(ctx, operation, name, base)
}
fn serve(
    program: String,
    startup: Startup,
    packages: Option<super::packages::Packages>,
    njc: Option<super::bytecode::DiskModules>,
    names: Vec<String>,
    requests: Receiver<Request>,
    ready: &Sender<Result<(), EngineError>>,
) -> Result<(), EngineError> {
    let entry = super::entry_directory()?.join("[loader]");
    let mut engine = Engine::from_source(
        EngineOptions {
            program,
            entry: entry.clone(),
            format: Format::Esm,
            args: vec![],
        },
        String::new(),
    )?
    .with_userdata(startup)?;
    if let Some(njc) = njc {
        engine = engine.with_userdata(njc)?;
    }
    if let Some(packages) = packages {
        engine = engine.with_userdata(packages)?;
    }
    let shared = engine.shared.as_ref().unwrap();
    let context = engine.context.take().unwrap();
    let result = context.with(|ctx| {
        crate::native::install(&ctx, shared)
            .and_then(|_| bootstrap(&ctx))
            .map_err(|e| caught(&ctx, e))?;
        let init: Function = internal::import(&ctx, "node/module/loader.js")
            .and_then(|ns| ns.get("createLoader"))
            .map_err(|e| caught(&ctx, e))?;
        let mut code = String::from("const hooks=[];\n");
        for name in names {
            code.push_str(&format!(
                "hooks.push(await import({}));\n",
                loader::js_string(&name)
            ));
        }
        code.push_str("export default hooks; export const importHook = name => import(name);");
        let (module, promise) =
            Module::declare(ctx.clone(), entry.to_string_lossy().as_ref(), code)
                .and_then(|m| m.eval())
                .map_err(|e| caught(&ctx, e))?;
        event_loop::drive(&ctx, shared, &promise, true)?;
        let hooks: rquickjs::Array = module.get("default").map_err(|e| caught(&ctx, e))?;
        let import: Function = module.get("importHook").map_err(|e| caught(&ctx, e))?;
        let init: Promise = init.call((hooks, import)).map_err(|e| caught(&ctx, e))?;
        event_loop::drive(&ctx, shared, &init, true)?;
        let handler: Function = init
            .result()
            .ok_or_else(|| EngineError::new("loader initialization pending"))?
            .map_err(|e| caught(&ctx, e))?;
        if ready.send(Ok(())).is_err() {
            return Ok(());
        }
        for request in requests {
            let result =
                dispatch(&ctx, shared, &handler, &request).map_err(|error| error.to_string());
            if request.reply.send(result).is_err() {
                break;
            }
        }
        Ok(())
    });
    shared.event_loop.borrow_mut().clear();
    shared.next_ticks.borrow_mut().clear();
    shared.unhandled.borrow_mut().clear();
    result
}
fn dispatch<'js>(
    ctx: &Ctx<'js>,
    shared: &Rc<Shared>,
    handler: &Function<'js>,
    request: &Request,
) -> Result<Option<String>, EngineError> {
    let promise: Promise = handler
        .call((
            request.operation,
            request.name.as_str(),
            request.base.as_str(),
        ))
        .map_err(|err| caught(ctx, err))?;
    event_loop::drive(ctx, shared, &promise, true)?;
    promise
        .result()
        .ok_or_else(|| EngineError::new("loader hook still pending"))?
        .map_err(|err| caught(ctx, err))
}

/// The loader owns all hook functions, including those installed after startup.
pub(super) fn register(ctx: Ctx<'_>, url: String, data: String) -> rquickjs::Result<()> {
    let shared = crate::native::shared(&ctx)?;
    let options = ctx.userdata::<Startup>().ok_or(rquickjs::Error::Unknown)?;
    if options.internal_loader {
        return Err(Exception::throw_type(&ctx, "Recursive loader registration"));
    }
    if shared.loader.get().is_none() {
        let thread = LoaderThread::start(&ctx, &options, shared.argv[0].clone())
            .map_err(|e| Exception::throw_message(&ctx, &e.to_string()))?;
        shared
            .loader
            .set(thread)
            .map_err(|_| Exception::throw_message(&ctx, "Loader already active"))?;
    }
    shared
        .loader
        .get()
        .unwrap()
        .call(&ctx, "register", &url, &data)?;
    Ok(())
}
