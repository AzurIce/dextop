use axum::{Router, http::HeaderMap, response::Redirect, routing::get};
use reqwest::Client;
use std::{
    fs,
    os::unix::fs::{MetadataExt, PermissionsExt},
    process::Stdio,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::{
    process::Command,
    time::{sleep, timeout},
};

const HOST: &str = env!("CARGO_BIN_EXE_dextop");
const LOGIN: &str = "test@example.invalid";
const HEADER: &str = "tailscale-user-login";
const TOKEN: &str = "mock.private-credential";

#[tokio::test]
async fn private_host() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::set_permissions(root, fs::Permissions::from_mode(0o700)).unwrap();
    let socket = root.join("admin.sock");
    let fixture = root.join("fixture");
    fs::create_dir(&fixture).unwrap();
    fs::write(fixture.join("widgets.js"), "export {}").unwrap();
    fs::write(
        fixture.join("extension.toml"),
        r#"
id = "fixture"
module = "widgets.js"
[[widgets]]
id = "test"
element = "test-card"
query = "overview"
"#,
    )
    .unwrap();
    let inspect = Command::new(HOST)
        .args(["ext", "inspect"])
        .arg(&fixture)
        .output()
        .await
        .unwrap();
    assert!(inspect.status.success());
    let grant = String::from_utf8(inspect.stdout)
        .unwrap()
        .replace("frontend = false", "frontend = true");
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let count = calls.clone();
    let mock = Router::new()
        .route(
            "/overview",
            get(move |headers: HeaderMap| async move {
                assert_eq!(headers["authorization"], format!("Bearer {TOKEN}"));
                assert!(!headers.contains_key(HEADER));
                count.fetch_add(1, Ordering::SeqCst);
                r#"{"visits":7}"#
            }),
        )
        .route("/echo", get(|| async { format!(r#""Bearer {TOKEN}""#) }))
        .route(
            "/redirect",
            get(|| async { Redirect::temporary("/overview") }),
        )
        .route(
            "/plain",
            get(|headers: HeaderMap| async move {
                assert!(!headers.contains_key("authorization"));
                "true"
            }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

    let mut config = format!(
        r#"
extensions = ["fixture"]
[access]
mode = "trusted_proxy"
socket = "{}"
origin = "https://example.invalid:8443"
proxy_uid = {}
admins = ["{LOGIN}"]
{grant}
"#,
        socket.display(),
        rustix::process::geteuid().as_raw()
    );
    for name in ["overview", "echo", "redirect", "plain"] {
        let credential = if name == "plain" {
            ""
        } else {
            "bearer_token_env = \"TEST_SECRET\""
        };
        config.push_str(&format!(
            r#"
[instances.{name}]
extension = "fixture"
transport = "http"
urls.overview = "http://{addr}/{name}"
refresh_ms = 30000
full_width = true
{credential}
[[widgets]]
id = "{name}"
instance = "{name}"
widget = "test"
"#
        ));
    }
    let start = || {
        let mut cmd = Command::new(HOST);
        cmd.current_dir(root)
            .kill_on_drop(true)
            .env_remove("TEST_SECRET")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        cmd
    };
    let file = root.join("dextop.toml");
    fs::write(&file, &config).unwrap();
    for token in [None, Some(""), Some("bad token")] {
        let mut cmd = start();
        if let Some(value) = token {
            cmd.env("TEST_SECRET", value);
        }
        let out = timeout(Duration::from_secs(5), cmd.output())
            .await
            .unwrap()
            .unwrap();
        assert!(!out.status.success() && !socket.exists());
        assert!(String::from_utf8_lossy(&out.stderr).contains("credential"));
    }
    let mut child = start().env("TEST_SECRET", TOKEN).spawn().unwrap();
    timeout(Duration::from_secs(5), async {
        while !socket.exists() {
            assert!(child.try_wait().unwrap().is_none());
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(fs::metadata(&socket).unwrap().mode() & 0o777, 0o600);
    let client = Client::builder()
        .unix_socket(socket)
        .no_proxy()
        .timeout(Duration::from_secs(4))
        .build()
        .unwrap();
    let request = |path: &str| client.get(format!("http://localhost/{path}"));
    let data = "api/data/overview/overview";
    for path in [
        "",
        "main.js",
        "layout.js",
        "editor.js",
        "style.css",
        "modules/fixture.js",
        "api/widgets",
        data,
        "missing",
    ] {
        for req in [
            request(path),
            request(path).header("x-forwarded-user", LOGIN),
            request(path).header(HEADER, "other@example.invalid"),
            request(path).header(HEADER, "Test@example.invalid"),
            request(path).header(HEADER, LOGIN).header(HEADER, LOGIN),
            request(path).header(HEADER, format!("{LOGIN},other")),
            request(path)
                .header(HEADER, LOGIN)
                .header("origin", "https://evil.invalid"),
            request(path)
                .header(HEADER, LOGIN)
                .header("sec-fetch-site", "same-site"),
            request(path)
                .header(HEADER, LOGIN)
                .header("sec-fetch-site", "cross-site"),
        ] {
            let response = req.header("x-dextop", "1").send().await.unwrap();
            assert_eq!(response.status(), 403);
            assert_eq!(response.headers()["cache-control"], "private, no-store");
            assert!(
                !response
                    .headers()
                    .contains_key("access-control-allow-origin")
            );
            assert!(response.bytes().await.unwrap().is_empty());
        }
    }
    assert_eq!(
        request(data)
            .header(HEADER, LOGIN)
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    for path in [
        "",
        "main.js",
        "layout.js",
        "editor.js",
        "style.css",
        "modules/fixture.js",
        "api/widgets",
        data,
        "api/data/plain/overview",
        "api/data/redirect/overview",
        "api/data/echo/overview",
    ] {
        let response = request(path)
            .header(HEADER, LOGIN)
            .header("sec-fetch-site", "same-origin")
            .send()
            .await
            .unwrap();
        assert_eq!(
            response.status(),
            if path.contains("redirect") || path.contains("echo") {
                502
            } else {
                200
            }
        );
        assert_eq!(response.headers()["cache-control"], "private, no-store");
        let body = response.text().await.unwrap();
        assert!(
            !body.contains(TOKEN)
                && !body.contains("TEST_SECRET")
                && !body.contains(&addr.to_string())
        );
        if path == data {
            assert_eq!(body, r#"{"visits":7}"#);
        }
        if path == "api/widgets" {
            assert!(body.contains("30000") && body.contains("\"full_width\":true"));
        }
    }
    sleep(Duration::from_millis(1050)).await;
    assert_eq!(
        request(data)
            .header(HEADER, LOGIN)
            .header("x-dextop", "1")
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    child.kill().await.unwrap();
    let out = child.wait_with_output().await.unwrap();
    for log in [out.stdout, out.stderr] {
        assert!(!String::from_utf8_lossy(&log).contains(TOKEN));
    }
}
