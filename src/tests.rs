use super::*;
use std::{
    sync::atomic::{AtomicUsize, Ordering},
    time::Duration,
};

async fn serve(app: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("http://{address}")
}

fn fixture() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    fs::write(
        dir.path().join("extension.toml"),
        include_str!("../extensions/system/extension.toml")
            .replace("x86_64-unknown-linux-gnu", "aarch64-unknown-other"),
    )
    .unwrap();
    fs::write(dir.path().join("widgets.js"), "export {}").unwrap();
    fs::create_dir(dir.path().join("bin")).unwrap();
    fs::write(dir.path().join("bin/dextop-system"), "foreign").unwrap();
    dir
}

fn config(address: &str) -> (Config, tempfile::TempDir) {
    let dir = fixture();
    let mut config: Config = toml::from_str(&format!(
        r#"
extensions = []
[access]
mode = "loopback"
[instances.office]
extension = "system"
transport = "http"
urls.snapshot = "{address}/sample?secret=private"
urls.hidden = "{address}/unbound"
[[widgets]]
id = "one"
instance = "office"
widget = "host"
"#
    ))
    .unwrap();
    config.extensions.push(dir.path().into());
    let pkg = Package::read(dir.path()).unwrap();
    config.trust.insert(
        pkg.digest,
        Grant {
            frontend: true,
            process: false,
        },
    );
    (config, dir)
}

#[tokio::test]
async fn concurrent_queries_share_one_get_and_keep_routes_private() {
    let calls = Arc::new(AtomicUsize::new(0));
    let count = calls.clone();
    let upstream = serve(Router::new().route(
        "/sample",
        get(move || async move {
            tokio::time::sleep(Duration::from_millis(50)).await;
            Json(count.fetch_add(1, Ordering::SeqCst))
        }),
    ))
    .await;
    let (cfg, dir) = config(&upstream);
    let (app, _) = load(cfg).unwrap();
    fs::write(dir.path().join("widgets.js"), "changed").unwrap();
    let url = serve(app).await;
    let client = Client::builder().no_proxy().build().unwrap();
    assert_eq!(
        client
            .get(format!("{url}/modules/system.js"))
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap(),
        "export {}"
    );
    let mut requests = tokio::task::JoinSet::new();
    for _ in 0..12 {
        let request = client.get(format!("{url}/api/data/office/snapshot"));
        requests.spawn(async move { request.send().await.unwrap().text().await.unwrap() });
    }
    while let Some(body) = requests.join_next().await {
        assert_eq!(body.unwrap(), "0");
    }
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    for path in [
        "api/data/office/hidden",
        "api/data/other/snapshot",
        "dextop.toml",
        "modules/bin/dextop-system",
        "modules/extension.toml",
        "api/trust",
        "extensions/system/extension.toml",
    ] {
        assert_eq!(
            client
                .get(format!("{url}/{path}"))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::NOT_FOUND
        );
    }
    let layout = client
        .get(format!("{url}/api/widgets"))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(
        layout.contains("\"element\":\"system-host\"")
            && layout.contains("\"role\":\"card\"")
            && layout.contains("\"default_span\":12")
            && layout.contains("\"allowed_spans\":[6,12]")
    );
    assert!(
        !layout.contains("private") && !layout.contains("collector") && !layout.contains(&upstream)
    );
}

#[tokio::test]
async fn timeout_is_visible_and_does_not_leak_url() {
    let upstream = serve(Router::new().route(
        "/sample",
        get(|| async {
            tokio::time::sleep(Duration::from_secs(5)).await;
            "late"
        }),
    ))
    .await;
    let (cfg, _dir) = config(&upstream);
    let (_, registry) = load(cfg).unwrap();
    let (status, Json(body)) =
        data(State(registry), Path(("office".into(), "snapshot".into()))).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert_eq!(body, json!({"error":"采样超时"}));
}

#[test]
fn reject_missing_query_mapping() {
    let (mut cfg, _dir) = config("http://127.0.0.1");
    if let Transport::Http { urls, .. } = &mut cfg.instances.get_mut("office").unwrap().transport {
        urls.remove("snapshot");
    }
    assert!(load(cfg).is_err());
}

#[test]
fn permissions_are_separate_and_require_the_exact_snapshot() {
    let (mut cfg, dir) = config("http://127.0.0.1");
    cfg.instances.get_mut("office").unwrap().transport = Transport::Process {
        config: Default::default(),
    };
    assert!(
        load(cfg)
            .err()
            .unwrap()
            .to_string()
            .contains("process approval")
    );
    let (mut cfg, _dir) = config("http://127.0.0.1");
    cfg.trust.values_mut().next().unwrap().process = true;
    cfg.instances.get_mut("office").unwrap().transport = Transport::Process {
        config: Default::default(),
    };
    assert!(
        load(cfg)
            .err()
            .unwrap()
            .to_string()
            .contains(package::TARGET)
    );
    let (mut cfg, _dir) = config("http://127.0.0.1");
    *cfg.trust.values_mut().next().unwrap() = Grant {
        frontend: false,
        process: true,
    };
    assert!(
        load(cfg)
            .err()
            .unwrap()
            .to_string()
            .contains("frontend approval")
    );
    let (cfg, changed) = config("http://127.0.0.1");
    fs::write(changed.path().join("bin/dextop-system"), "changed").unwrap();
    assert!(load(cfg).is_err());

    let out = tempfile::tempdir().unwrap();
    let path = out.path().join("system.dext");
    package::pack(dir.path(), &path).unwrap();
    let (mut cfg, _dir) = config("http://127.0.0.1");
    cfg.extensions = vec![path.clone()];
    assert!(load(cfg).is_err());
    let (mut cfg, _dir) = config("http://127.0.0.1");
    cfg.extensions = vec![path.clone()];
    cfg.trust.insert(
        Package::read(&path).unwrap().digest,
        Grant {
            frontend: true,
            process: true,
        },
    );
    fs::write(dir.path().join("widgets.js"), "changed").unwrap();
    fs::remove_file(&path).unwrap();
    package::pack(dir.path(), &path).unwrap();
    assert!(
        load(cfg)
            .err()
            .unwrap()
            .to_string()
            .contains("frontend approval")
    );
}

#[test]
fn directories_reject_symlinks_external_references_and_extra_files() {
    let dir = fixture();
    let path = dir.path();
    fs::write(path.join("install.sh"), "exit 1").unwrap();
    assert!(Package::read(path).is_err());
    fs::remove_file(path.join("install.sh")).unwrap();
    let file = path.join("widgets.js");
    fs::remove_file(&file).unwrap();
    std::os::unix::fs::symlink("../widgets.js", &file).unwrap();
    assert!(Package::read(path).is_err());
    fs::remove_file(file).unwrap();
    fs::write(
        path.join("extension.toml"),
        "id='test'\nmodule='../main.js'\nwidgets=[]",
    )
    .unwrap();
    assert!(Package::read(path).is_err());
}

#[test]
fn no_backend_is_required_for_http() {
    let (mut cfg, dir) = config("http://127.0.0.1");
    let path = dir.path().join("extension.toml");
    let raw = fs::read_to_string(&path).unwrap();
    fs::write(
        path,
        format!(
            "{}{}",
            &raw[..raw.find("[executables]").unwrap()],
            &raw[raw.find("[[widgets]]").unwrap()..]
        ),
    )
    .unwrap();
    fs::remove_file(dir.path().join("bin/dextop-system")).unwrap();
    let pkg = Package::read(dir.path()).unwrap();
    assert!(pkg.binary().is_err());
    cfg.trust.insert(
        pkg.digest,
        Grant {
            frontend: true,
            process: false,
        },
    );
    assert!(load(cfg).is_ok());
}

#[test]
fn multiple_targets_select_only_the_host_and_seal_its_bytes() {
    use std::io::Write;
    let dir = fixture();
    let manifest = dir.path().join("extension.toml");
    let raw = fs::read_to_string(&manifest).unwrap();
    fs::write(
        &manifest,
        raw.replace(
            "[executables]",
            &format!("[executables]\n{} = \"bin/local\"", package::TARGET),
        ),
    )
    .unwrap();
    let expected = b"\x7fELFtest";
    fs::write(dir.path().join("bin/local"), expected).unwrap();
    let pkg = Package::read(dir.path()).unwrap();
    assert_eq!(pkg.binary().unwrap(), expected);
    let mut program = process::seal(pkg.binary().unwrap()).unwrap();
    assert!(program.write_all(b"changed").is_err());
    assert!(program.set_len(0).is_err());
    assert!(process::seal(b"#!/bin/sh").is_err());
}

#[tokio::test]
async fn listing_without_a_grant_never_contacts_http() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (mut cfg, _dir) = config(&format!("http://{}", listener.local_addr().unwrap()));
    cfg.trust.clear();
    assert!(
        load(cfg)
            .err()
            .unwrap()
            .to_string()
            .contains("frontend approval")
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(50), listener.accept())
            .await
            .is_err()
    );
}

struct BackendFixture {
    files: tempfile::TempDir,
    package: tempfile::TempDir,
}

impl BackendFixture {
    fn new() -> Self {
        let files = tempfile::tempdir().unwrap();
        let package = fixture();
        fs::write(
            package.path().join("extension.toml"),
            include_str!("../extensions/system/extension.toml")
                .replace("x86_64-unknown-linux-gnu", package::TARGET),
        )
        .unwrap();
        assert!(
            std::process::Command::new("rustc")
                .env("TEST_DIR", files.path())
                .args(
                    std::env::var("RUSTFLAGS")
                        .unwrap_or_default()
                        .split_whitespace()
                )
                .args([
                    "--edition=2024",
                    "-Cstrip=symbols",
                    "src/fixtures/backend.rs",
                    "-o"
                ])
                .arg(package.path().join("bin/dextop-system"))
                .status()
                .unwrap()
                .success()
        );
        Self { files, package }
    }

    fn mode(&self, mode: &str) {
        fs::write(self.files.path().join("mode"), mode).unwrap();
    }

    fn registry(&self, mode: &str, idle: Duration) -> Arc<Registry> {
        self.mode(mode);
        fs::write(self.files.path().join("log"), "").unwrap();
        let mut cfg: Config = toml::from_str(
            &include_str!("../dextop.toml").replace("config = {}", "config = { channel = 42 }"),
        )
        .unwrap();
        cfg.extensions = vec![self.package.path().to_owned()];
        let pkg = Package::read(self.package.path()).unwrap();
        cfg.trust.insert(
            pkg.digest,
            Grant {
                frontend: true,
                process: true,
            },
        );
        load_with_idle(cfg, idle).unwrap().1
    }

    fn log(&self) -> Vec<Value> {
        fs::read_to_string(self.files.path().join("log"))
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap_or_else(|_| json!(line)))
            .collect()
    }
}

async fn request(registry: &Arc<Registry>, query: &str) -> (StatusCode, Value) {
    let (status, Json(body)) = data(
        State(registry.clone()),
        Path(("local".into(), query.into())),
    )
    .await;
    (status, body)
}

fn reaped(pid: &Value) -> bool {
    !std::path::Path::new(&format!("/proc/{}", pid.as_u64().unwrap())).exists()
}

#[tokio::test]
async fn lazy_shared_session_reaps_without_traffic_and_reinitializes() {
    let backend = BackendFixture::new();
    let registry = backend.registry("slow", Duration::from_millis(150));
    assert_eq!(request(&registry, "hidden").await.0, StatusCode::NOT_FOUND);
    assert!(backend.log().is_empty());
    let mut requests = tokio::task::JoinSet::new();
    for _ in 0..12 {
        let registry = registry.clone();
        requests.spawn(async move { request(&registry, "snapshot").await });
    }
    for result in requests.join_all().await {
        assert_eq!(result, (StatusCode::OK, json!({"sample":42})));
    }
    assert_eq!(request(&registry, "hidden").await.0, StatusCode::NOT_FOUND);
    let log = backend.log();
    assert_eq!(log.len(), 3);
    assert_eq!(
        log[1],
        json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"instance":"local","config":{"channel":42}}})
    );
    assert_eq!(
        log[2],
        json!({"jsonrpc":"2.0","id":2,"method":"query","params":{"name":"snapshot"}})
    );
    tokio::time::timeout(Duration::from_secs(2), async {
        while !reaped(&log[0]) {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(backend.log()[3]["method"], "shutdown");
    assert_eq!(backend.log()[4], "exit");
    assert_eq!(request(&registry, "snapshot").await.0, StatusCode::OK);
    registry.stop().await;
    assert_eq!(
        request(&registry, "snapshot").await.0,
        StatusCode::BAD_GATEWAY
    );
    let log = backend.log();
    assert_eq!(log.len(), 10);
    assert_ne!(log[0], log[5]);
    assert_eq!(log[1..5], log[6..]);
    assert!(reaped(&log[5]));
}

#[tokio::test]
async fn shutdown_bounds_wait_even_after_success_reply() {
    let backend = BackendFixture::new();
    let registry = backend.registry("hang", Duration::from_secs(30));
    assert_eq!(request(&registry, "snapshot").await.0, StatusCode::OK);
    assert_eq!(request(&registry, "snapshot").await.0, StatusCode::OK);
    tokio::time::timeout(Duration::from_secs(2), registry.stop())
        .await
        .unwrap();
    let log = backend.log();
    assert_eq!(log[3]["method"], "shutdown");
    assert_eq!(log.len(), 4);
    assert!(reaped(&log[0]));
}

#[tokio::test]
async fn failed_sessions_are_reaped_and_retried_after_cache_expiry() {
    let backend = BackendFixture::new();
    for mode in [
        "missing",
        "malformed",
        "wrong-id",
        "invalid",
        "crash",
        "timeout",
    ] {
        let registry = backend.registry(mode, Duration::from_secs(30));
        let (status, body) = request(&registry, "snapshot").await;
        assert_eq!(status, StatusCode::BAD_GATEWAY, "{mode}");
        let log = backend.log();
        assert!(reaped(&log[0]));
        if matches!(mode, "missing" | "malformed") {
            assert_eq!(log.len(), 2);
        }
        if mode == "timeout" {
            assert_eq!(body["error"], "采样超时");
            backend.mode("normal");
            tokio::time::sleep(Duration::from_secs(1)).await;
            assert_eq!(request(&registry, "snapshot").await.0, StatusCode::OK);
            registry.stop().await;
            let log = backend.log();
            assert_eq!(log[4]["method"], "initialize");
            assert!(reaped(&log[3]));
        }
    }
}

#[tokio::test]
async fn later_sample_reuses_process_and_moves_the_idle_deadline() {
    let backend = BackendFixture::new();
    let registry = backend.registry("normal", Duration::from_millis(1800));
    assert_eq!(request(&registry, "snapshot").await.0, StatusCode::OK);
    for _ in 0..2 {
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert_eq!(request(&registry, "snapshot").await.0, StatusCode::OK);
    }
    registry.stop().await;
    let log = backend.log();
    assert_eq!(log.len(), 7);
    assert_eq!(log[1]["method"], "initialize");
    for entry in &log[2..5] {
        assert_eq!(entry["method"], "query");
    }
    assert_eq!(log[5]["method"], "shutdown");
    assert!(reaped(&log[0]));
}

#[test]
fn http_rejects_insecure_or_mixed_bearer_destinations() {
    let client = Client::new();
    for endpoint in [
        "http://example.invalid",
        "http://localhost",
        "http://127.0.0.1:88",
        "https://example.invalid",
    ] {
        let urls = HashMap::from([
            ("a".into(), "http://127.0.0.1:87".into()),
            ("b".into(), endpoint.into()),
        ]);
        let err = Source::http(client.clone(), &urls, Some("TEST_SECRET"), None)
            .err()
            .unwrap();
        assert!(err.to_string().contains("bearer requires"));
    }
    assert!(Source::http(client, &HashMap::new(), None, Some(0)).is_err());
}

#[test]
fn deployment_example_requires_explicit_access_and_grants() {
    let example = include_str!("../deploy/admin.toml");
    let config: Config = toml::from_str(example).unwrap();
    assert!(config.trust.is_empty());
    assert!(
        matches!(config.access,access::Access::TrustedProxy { admins, .. } if admins.is_empty())
    );
    assert!(toml::from_str::<Config>(&example.replace("[access]", "[unknown]")).is_err());
    assert!(
        toml::from_str::<Config>(&example.replace("bearer_token_env", "bearer_token")).is_err()
    );
}

#[tokio::test]
async fn manifest_roles_and_spans_validate_and_expose_on_api_widgets() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("widgets.js"), "export {}").unwrap();
    fs::write(
        dir.path().join("extension.toml"),
        r#"
id = "demo"
module = "widgets.js"

[[widgets]]
id = "filters"
element = "demo-filters"
query = "overview"
role = "toolbar"

[[widgets]]
id = "legacy"
element = "demo-legacy"
query = "overview"

[[widgets]]
id = "pages"
element = "demo-pages"
query = "overview"
role = "card"
default_span = 6
allowed_spans = [4, 6, 12]
"#,
    )
    .unwrap();
    let pkg = Package::read(dir.path()).unwrap();
    let mut cfg: Config = toml::from_str(
        r#"
extensions = []
[access]
mode = "loopback"
[instances.demo]
extension = "demo"
transport = "http"
urls.overview = "http://127.0.0.1:1/overview"
[[widgets]]
id = "bar"
instance = "demo"
widget = "filters"
[[widgets]]
id = "old"
instance = "demo"
widget = "legacy"
[[widgets]]
id = "list"
instance = "demo"
widget = "pages"
"#,
    )
    .unwrap();
    cfg.extensions.push(dir.path().into());
    cfg.trust.insert(
        pkg.digest,
        Grant {
            frontend: true,
            process: false,
        },
    );
    let (app, _) = load(cfg).unwrap();
    let url = serve(app).await;
    let client = Client::builder().no_proxy().build().unwrap();
    let widgets: Value = serde_json::from_str(
        &client
            .get(format!("{url}/api/widgets"))
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap(),
    )
    .unwrap();
    let items = widgets.as_array().unwrap();
    assert_eq!(items.len(), 3);
    // Toolbar omits default_span & allowed_spans when not set
    assert_eq!(items[0]["role"], "toolbar");
    assert!(items[0].get("default_span").is_none());
    assert!(items[0].get("allowed_spans").is_none());
    // Legacy card gets defaults: role="card", default_span=12, allowed_spans=[4,6,8,12]
    assert_eq!(items[1]["role"], "card");
    assert_eq!(items[1]["default_span"], 12);
    assert_eq!(items[1]["allowed_spans"], json!([4, 6, 8, 12]));
    // Explicit card preserves declared span & allowed_spans
    assert_eq!(items[2]["role"], "card");
    assert_eq!(items[2]["default_span"], 6);
    assert_eq!(items[2]["allowed_spans"], json!([4, 6, 12]));
    assert_eq!(items[2]["extension"], "demo");

    // Invalid manifest variations must all be rejected
    for bad in [
        r#"role = "banner""#,
        r#"default_span = 5"#,
        r#"allowed_spans = [3, 6]"#,
        r#"allowed_spans = []"#,
        r#"default_span = 8
allowed_spans = [4, 6, 12]"#,
        r#"allowed_spans = [6, 6, 12]"#,
        r#"unknown_field = true"#,
    ] {
        fs::write(
            dir.path().join("extension.toml"),
            format!(
                "id = \"demo\"\nmodule = \"widgets.js\"\n[[widgets]]\nid = \"bad\"\nelement = \"demo-bad\"\nquery = \"q\"\n{bad}\n"
            ),
        )
        .unwrap();
        assert!(Package::read(dir.path()).is_err(), "should reject: {bad}");
    }
}
