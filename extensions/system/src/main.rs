mod services;
use axum::{Json, Router, routing::get};
use serde_json::{Value, json};
use std::{
    io::{self, BufRead, Write},
    sync::{Arc, Mutex},
    time::{Instant, SystemTime, UNIX_EPOCH},
};
use sysinfo::{MINIMUM_CPU_UPDATE_INTERVAL, System};

struct Collector {
    system: System,
    profiler: services::Profiler,
    previous: Option<(Instant, Value)>,
}

impl Collector {
    async fn new(config: services::Config) -> Self {
        let mut system = System::new();
        system.refresh_cpu_usage();
        tokio::time::sleep(MINIMUM_CPU_UPDATE_INTERVAL).await;
        Self {
            system,
            profiler: services::Profiler::new(config),
            previous: None,
        }
    }

    fn snapshot(&mut self) -> Value {
        if let Some((time, value)) = &self.previous
            && time.elapsed() < MINIMUM_CPU_UPDATE_INTERVAL
        {
            return value.clone();
        }
        self.system.refresh_cpu_usage();
        self.system.refresh_memory();
        let mut value = json!({
            "sampled_at_ms": SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis(),
            "host": System::host_name(),
            "cpu_percent": self.system.global_cpu_usage(),
            "memory_used_bytes": self.system.used_memory(),
            "memory_total_bytes": self.system.total_memory()
        });
        self.profiler.append(&mut value, self.system.cpus().len());
        self.previous = Some((Instant::now(), value.clone()));
        value
    }
}
enum Backend {
    New,
    Ready(Box<Collector>),
    Closed,
}

impl Backend {
    async fn rpc(&mut self, line: &str) -> Value {
        let Ok(request) = serde_json::from_str::<Value>(line) else {
            return json!({"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}});
        };
        let id = &request["id"];
        if request["jsonrpc"] != "2.0" || !request["method"].is_string() || !id.is_u64() {
            return json!({"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Invalid request"}});
        }
        let error = |code: i32, message: &str| json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}});
        let params = &request["params"];
        let invalid = || error(-32602, "Invalid params");
        let result = match request["method"].as_str().unwrap() {
            "initialize" if matches!(self, Self::New) => {
                if !params["instance"].as_str().is_some_and(|s| !s.is_empty())
                    || !params["config"].is_object()
                    || params.as_object().unwrap().len() != 2
                {
                    return invalid();
                }
                let Some(config) = services::Config::parse(&params["config"]) else {
                    return invalid();
                };
                *self = Self::Ready(Box::new(Collector::new(config).await));
                json!({"queries":["snapshot"]})
            }
            "query" if let Self::Ready(collector) = self => {
                if *params != json!({"name":"snapshot"}) {
                    return invalid();
                }
                collector.snapshot()
            }
            "shutdown" if matches!(self, Self::Ready(_)) => {
                if request.get("params").is_some() && *params != json!({}) {
                    return invalid();
                }
                *self = Self::Closed;
                Value::Null
            }
            "initialize" | "query" | "shutdown" => return error(-32000, "Invalid lifecycle state"),
            _ => return error(-32601, "Method not found"),
        };
        json!({"jsonrpc":"2.0","id":id,"result":result})
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> io::Result<()> {
    match std::env::args().skip(1).collect::<Vec<_>>().as_slice() {
        [] => {
            let mut backend = Backend::New;
            let mut out = io::stdout().lock();
            for line in io::stdin().lock().lines() {
                writeln!(out, "{}", backend.rpc(&line?).await)?;
                out.flush()?;
                if matches!(backend, Backend::Closed) {
                    break;
                }
            }
            Ok(())
        }
        [flag, port] if flag == "--http" => {
            let port = port.parse::<u16>().map_err(io::Error::other)?;
            let shared = Arc::new(Mutex::new(Collector::new(Default::default()).await));
            let app = Router::new().route(
                "/snapshot",
                get(move || async move { Json(shared.lock().unwrap().snapshot()) }),
            );
            axum::serve(
                tokio::net::TcpListener::bind(("127.0.0.1", port)).await?,
                app,
            )
            .await
        }
        _ => Err(io::Error::other("usage: dextop-system [--http PORT]")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn call(backend: &mut Backend, method: &str, params: Value) -> Value {
        let reply = backend
            .rpc(&json!({"jsonrpc":"2.0","id":9,"method":method,"params":params}).to_string())
            .await;
        assert_eq!(reply["id"], 9);
        reply
    }

    #[tokio::test]
    async fn lifecycle_and_snapshot() {
        let mut backend = Backend::New;
        assert_eq!(backend.rpc("{").await["error"]["code"], -32700);
        assert_eq!(backend.rpc("{}").await["error"]["code"], -32600);
        let query = json!({"name":"snapshot"});
        for method in ["query", "shutdown"] {
            assert_eq!(
                call(&mut backend, method, query.clone()).await["error"]["code"],
                -32000
            );
        }
        assert_eq!(
            call(&mut backend, "initialize", json!({})).await["error"]["code"],
            -32602
        );
        let start = Instant::now();
        let init = json!({"instance":"local","config":{}});
        assert_eq!(
            call(&mut backend, "initialize", init.clone()).await["result"],
            json!({"queries":["snapshot"]})
        );
        assert!(start.elapsed() >= MINIMUM_CPU_UPDATE_INTERVAL);
        assert_eq!(
            call(&mut backend, "initialize", init).await["error"]["code"],
            -32000
        );
        assert_eq!(
            call(&mut backend, "snapshot", json!({})).await["error"]["code"],
            -32601
        );
        for method in ["query", "shutdown"] {
            assert_eq!(
                call(&mut backend, method, json!({"name":"unknown"})).await["error"]["code"],
                -32602
            );
        }
        let reply = call(&mut backend, "query", query).await;
        let sample = &reply["result"];
        assert!(sample["sampled_at_ms"].as_u64().unwrap() > 0);
        assert!((0.0..=100.0).contains(&sample["cpu_percent"].as_f64().unwrap()));
        let total = sample["memory_total_bytes"].as_u64().unwrap();
        assert!(total > 0 && sample["memory_used_bytes"].as_u64().unwrap() <= total);
        assert_eq!(
            call(&mut backend, "shutdown", json!({}))
                .await
                .get("result"),
            Some(&Value::Null)
        );
        assert!(matches!(backend, Backend::Closed));
    }
}
