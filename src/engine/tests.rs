use super::*;

fn engine(source: &str) -> Engine {
    Engine::from_source(
        EngineOptions {
            entry: "isolation.mjs".into(),
            program: "nanojs".into(),
            format: Format::Esm,
            args: vec![],
        },
        source.into(),
    )
    .unwrap()
}

#[test]
fn nested_engines_have_independent_handles() {
    // A nested run on the same OS thread tears down its own handles while the
    // outer engine still has an open listener, timer, VM realm and database.
    let source = r#"
        import {createServer} from "node:net";
        import {DatabaseSync} from "node:sqlite";
        import {createContext,runInContext} from "node:vm";
        import {setEnvironmentData,getEnvironmentData} from "node:worker_threads";
        if(getEnvironmentData('owner') !== undefined) throw Error('worker state reused');
        const owner = typeof nested === 'function' ? 41 : 23;
        setEnvironmentData('owner',owner);
        const db = new DatabaseSync(':memory:');
        db.function('owner', () => owner);
        const realm = createContext({owner});
        const server = createServer();
        await new Promise((resolve,reject) => server.once('error',reject).listen(0,'127.0.0.1',resolve));
        const timer = new Promise(resolve => setTimeout(resolve,1));
        if (owner === 41) nested();
        await timer;
        if (getEnvironmentData('owner') !== owner ||
            db.prepare('select owner() as value').get().value !== owner ||
            runInContext('owner',realm) !== owner ||
            !server.address().port) throw Error('lost engine state');
        await new Promise(resolve => server.close(resolve));
    "#;
    for _ in 0..2 {
        let outer = engine(source);
        outer.context.as_ref().unwrap().with(|ctx| {
            let callback = Function::new(ctx.clone(), move |ctx: Ctx| {
                engine(source)
                    .run()
                    .map(|_| ())
                    .map_err(|e| rquickjs::Exception::throw_message(&ctx, e.message()))
            })
            .unwrap();
            ctx.globals().set("nested", callback).unwrap();
        });
        assert_eq!(outer.run().unwrap().exit_code, 0);
    }
}
