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

fn config(address: &str) -> Dashboard {
    toml::from_str(&format!(
        r#"
extensions = ["extensions/system"]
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
    .unwrap()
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
    let (app, _) = load(config(&upstream)).unwrap();
    let url = serve(app).await;
    let client = Client::builder().no_proxy().build().unwrap();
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
        "dashboard.toml",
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
    let (_, registry) = load(config(&upstream)).unwrap();
    let (status, _, Json(body)) =
        data(State(registry), Path(("office".into(), "snapshot".into()))).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert_eq!(body, json!({"error":"采样超时"}));
}

#[test]
fn reject_missing_query_mapping() {
    let mut cfg = config("http://127.0.0.1");
    if let Transport::Http { urls } = &mut cfg.instances.get_mut("office").unwrap().transport {
        urls.remove("snapshot");
    }
    assert!(load(cfg).is_err());
}
