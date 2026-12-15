mod source;
use anyhow::{Context, Result, ensure};
use axum::{
    Json, Router,
    extract::{Path, State},
    http::{StatusCode, header},
    routing::get,
};
use reqwest::{Client, Url, redirect::Policy};
use serde::Deserialize;
use serde_json::{Value, json};
use source::{Instance, Source};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::PathBuf,
    sync::Arc,
};
use tokio::sync::Mutex;
use tower_http::services::ServeFile;

#[derive(Deserialize)]
struct Dashboard {
    extensions: Vec<PathBuf>,
    instances: HashMap<String, Binding>,
    widgets: Vec<Widget>,
}
#[derive(Deserialize)]
struct Binding {
    extension: String,
    #[serde(flatten)]
    transport: Transport,
}
#[derive(Deserialize)]
#[serde(tag = "transport", rename_all = "lowercase")]
enum Transport {
    Process,
    Http { urls: HashMap<String, String> },
}
#[derive(Deserialize)]
struct Widget {
    id: String,
    instance: String,
    widget: String,
    #[serde(default)]
    config: serde_json::Map<String, Value>,
}
#[derive(Deserialize)]
struct Extension {
    id: String,
    module: PathBuf,
    executable: Option<PathBuf>,
    widgets: Vec<Definition>,
}
#[derive(Deserialize)]
struct Definition {
    id: String,
    element: String,
    query: String,
}

#[derive(Default)]
struct Registry {
    instances: HashMap<String, Mutex<Instance>>,
    allowed: HashSet<(String, String)>,
}

fn valid(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

fn load(config: Dashboard) -> Result<(Router, Arc<Registry>)> {
    let mut app = Router::new();
    let mut extensions = HashMap::new();
    let mut elements = HashSet::new();
    for dir in config.extensions {
        let ext: Extension = toml::from_str(&fs::read_to_string(dir.join("extension.toml"))?)?;
        ensure!(
            valid(&ext.id) && !extensions.contains_key(&ext.id),
            "invalid or duplicate extension {}",
            ext.id
        );
        let mut ids = HashSet::new();
        for def in &ext.widgets {
            ensure!(
                valid(&def.id)
                    && ids.insert(&def.id)
                    && valid(&def.query)
                    && def.element.contains('-')
                    && valid(&def.element)
                    && elements.insert(def.element.clone()),
                "invalid or duplicate definition {}",
                def.id
            );
        }
        let module = dir.join(&ext.module);
        ensure!(module.is_file(), "missing module {}", module.display());
        app = app.route_service(&format!("/modules/{}.js", ext.id), ServeFile::new(module));
        extensions.insert(ext.id.clone(), (dir, ext));
    }
    let client = Client::builder()
        .redirect(Policy::none())
        .no_proxy()
        .build()?;
    let mut registry = Registry::default();
    for (name, binding) in &config.instances {
        ensure!(valid(name), "invalid instance {name}");
        let (dir, ext) = extensions
            .get(&binding.extension)
            .context("unknown extension")?;
        let source = match &binding.transport {
            Transport::Process => Source::Process {
                program: dir.join(ext.executable.as_ref().context("missing executable")?),
                child: None,
                sequence: 0,
            },
            Transport::Http { urls } => {
                let mut parsed = HashMap::new();
                for (key, address) in urls {
                    let url = Url::parse(address)?;
                    ensure!(matches!(url.scheme(), "http" | "https"), "invalid scheme");
                    parsed.insert(key.clone(), url);
                }
                Source::Http {
                    client: client.clone(),
                    urls: parsed,
                }
            }
        };
        registry.instances.insert(
            name.clone(),
            Mutex::new(Instance {
                source,
                cache: HashMap::new(),
            }),
        );
    }
    let mut layout = vec![];
    let mut ids = HashSet::new();
    for w in config.widgets {
        ensure!(
            valid(&w.id) && ids.insert(w.id.clone()),
            "invalid or duplicate widget {}",
            w.id
        );
        let binding = config
            .instances
            .get(&w.instance)
            .context("unknown instance")?;
        let ext = &extensions[&binding.extension].1;
        let def = ext
            .widgets
            .iter()
            .find(|d| d.id == w.widget)
            .context("unknown widget")?;
        if let Transport::Http { urls } = &binding.transport {
            ensure!(
                urls.contains_key(&def.query),
                "missing URL for {}",
                def.query
            );
        }
        registry
            .allowed
            .insert((w.instance.clone(), def.query.clone()));
        layout.push(json!({"id":w.id,"module":format!("/modules/{}.js",ext.id),"element":def.element,"instance":w.instance,"query":def.query,"config":w.config}));
    }
    let registry = Arc::new(registry);
    let app = app
        .route_service("/", ServeFile::new("web/index.html"))
        .route_service("/main.js", ServeFile::new("web/main.js"))
        .route_service("/style.css", ServeFile::new("web/style.css"))
        .route("/api/widgets", get(Json(layout)))
        .route("/api/data/{instance}/{query}", get(data))
        .with_state(registry.clone());
    Ok((app, registry))
}

async fn data(
    State(registry): State<Arc<Registry>>,
    Path(key): Path<(String, String)>,
) -> (
    StatusCode,
    [(header::HeaderName, &'static str); 1],
    Json<Value>,
) {
    let headers = [(header::CACHE_CONTROL, "no-store")];
    if !registry.allowed.contains(&key) {
        return (
            StatusCode::NOT_FOUND,
            headers,
            Json(json!({"error":"未知查询"})),
        );
    }
    match registry.instances[&key.0].lock().await.sample(&key.1).await {
        Ok(value) => (StatusCode::OK, headers, Json(value)),
        Err(message) => (
            StatusCode::BAD_GATEWAY,
            headers,
            Json(json!({"error":message})),
        ),
    }
}

async fn shutdown() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut term = signal(SignalKind::terminate()).unwrap();
        tokio::select! { _=term.recv()=>{}, _=tokio::signal::ctrl_c()=>{} }
    }
    #[cfg(not(unix))]
    tokio::signal::ctrl_c().await.unwrap();
}

#[tokio::main]
async fn main() -> Result<()> {
    let file = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "dashboard.toml".into());
    let (app, registry) = load(toml::from_str(&fs::read_to_string(file)?)?)?;
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 8080)).await?;
    println!("http://127.0.0.1:8080");
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown())
        .await?;
    for instance in registry.instances.values() {
        instance.lock().await.source.stop().await;
    }
    Ok(())
}

#[cfg(test)]
mod tests;
