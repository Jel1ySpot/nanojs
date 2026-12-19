//! Translate validated manifest settings into nanojs startup options.
use crate::model::Manifest;
use anyhow::{ensure, Result};
use serde_json::Value;

pub fn expanded(m: &Manifest) -> Result<Vec<String>> {
    let mut args = arguments(m)?;
    nanojs_format::index::expand_grants(&mut args).map_err(anyhow::Error::msg)?;
    Ok(args)
}

pub fn arguments(m: &Manifest) -> Result<Vec<String>> {
    let mut args = vec![];
    for (key, v) in &m.build.runtime_flags {
        let flag = match key.as_str() {
            "disallow_code_generation" => "disallow-code-generation-from-strings".to_string(),
            _ => key.replace('_', "-"),
        };
        if key == "stack_trace_limit" {
            ensure!(
                v.as_u64().is_some_and(|n| n <= u32::MAX.into()),
                "stack_trace_limit exceeds u32"
            )
        }
        match v {
            Value::Bool(true) => args.push(format!("--{flag}")),
            Value::Bool(false) => {}
            Value::String(s) => args.push(format!("--{flag}={s}")),
            n => args.push(format!("--{flag}={n}")),
        }
    }
    for condition in &m.build.conditions {
        args.push(format!("--conditions={condition}"));
    }
    if let Some(grants) = &m.permissions {
        args.push("--permission".into());
        for (k, v) in grants {
            let flag = format!("--allow-{}", k.replace('_', "-"));
            if v == true {
                args.push(if k.starts_with("fs_") {
                    format!("{flag}=*")
                } else {
                    flag
                });
            } else if let Some(paths) = v.as_array() {
                for path in paths {
                    args.push(format!("{flag}={}", path.as_str().unwrap()));
                }
            }
        }
    }
    Ok(args)
}
