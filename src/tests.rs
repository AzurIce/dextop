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
[instances.office]
extension = "system"
transport = "http"
urls.snapshot = "{address}/sample?secret=private"
urls.hidden = "{address}/unbound"
[[widgets]]
id = "one"
instance = "office"
widget = "cpu"
[[widgets]]
id = "two"
instance = "office"
widget = "memory"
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
    assert!(layout.contains("system-cpu") && layout.contains("system-memory"));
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
    let (status, _, Json(body)) =
        data(State(registry), Path(("office".into(), "snapshot".into()))).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert_eq!(body, json!({"error":"采样超时"}));
}

#[test]
fn reject_missing_query_mapping() {
    let (mut cfg, _dir) = config("http://127.0.0.1");
    if let Transport::Http { urls } = &mut cfg.instances.get_mut("office").unwrap().transport {
        urls.remove("snapshot");
    }
    assert!(load(cfg).is_err());
}

#[test]
fn permissions_are_separate_and_require_the_exact_snapshot() {
    let (mut cfg, dir) = config("http://127.0.0.1");
    cfg.instances.get_mut("office").unwrap().transport = Transport::Process;
    assert!(
        load(cfg)
            .err()
            .unwrap()
            .to_string()
            .contains("process approval")
    );
    let (mut cfg, _dir) = config("http://127.0.0.1");
    cfg.trust.values_mut().next().unwrap().process = true;
    cfg.instances.get_mut("office").unwrap().transport = Transport::Process;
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
    let Source::Process {
        mut program, child, ..
    } = Source::process(pkg.binary().unwrap()).unwrap()
    else {
        unreachable!()
    };
    assert!(child.is_none());
    assert!(program.write_all(b"changed").is_err());
    assert!(program.set_len(0).is_err());
    assert!(Source::process(b"#!/bin/sh").is_err());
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
