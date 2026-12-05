//! `cargo run --manifest-path aws/onebox/catalog/Cargo.toml > aws/onebox/catalog.json`
//!
//! Prints the AWS resources Macro's services expect, taken straight from the
//! upstream catalog the local stack provisions LocalStack from. Rerun after
//! pulling upstream; the Pulumi stack reads the JSON.
#![allow(dead_code)]

#[path = "../../../../tooling/xtask/crates/xtask_local/src/local/resources.rs"]
mod resources;

use serde_json::{Value, json};

fn main() {
    let queues: Vec<Value> = resources::QUEUES
        .iter()
        .map(|queue| {
            let bindings: Vec<Value> = queue
                .bindings
                .iter()
                .map(|&(key, form)| {
                    let form = match form {
                        resources::QueueForm::Name => "name",
                        resources::QueueForm::Url => "url",
                    };
                    json!({ "env": key, "form": form })
                })
                .collect();
            let mut attributes: Vec<(String, String)> = queue
                .attributes()
                .into_iter()
                .map(|(name, value)| (name.as_str().to_string(), value))
                .collect();
            attributes.sort();
            let attributes: serde_json::Map<String, Value> =
                attributes.into_iter().map(|(k, v)| (k, Value::String(v))).collect();
            json!({
                "name": queue.name,
                "fifo": queue.name.ends_with(".fifo"),
                "bindings": bindings,
                "attributes": attributes,
            })
        })
        .collect();
    let buckets: Vec<Value> = resources::BUCKETS
        .iter()
        .map(|b| json!({ "name": b.name, "env": b.env_key }))
        .collect();
    let tables: Vec<Value> = resources::TABLES
        .iter()
        .map(|t| json!({ "name": t.name, "env": t.env_key }))
        .collect();
    let catalog = json!({
        "queues": queues,
        "buckets": buckets,
        "tables": tables,
        "kmsAliases": [
            resources::CURSOR_API_KEY_KMS_ALIAS,
            resources::CODEX_OAUTH_KMS_ALIAS,
            resources::MCP_OAUTH_KMS_ALIAS,
            resources::AGENT_BROWSER_PROXY_KMS_ALIAS,
            resources::MICROSOFT_TOKEN_KMS_ALIAS,
            resources::WHATSAPP_SESSION_KMS_ALIAS,
        ],
        "docStorageBucket": resources::DOC_STORAGE_BUCKET,
        "uploadFinalizerQueue": resources::UPLOAD_FINALIZER_QUEUE,
    });
    println!("{}", serde_json::to_string_pretty(&catalog).unwrap());
}
