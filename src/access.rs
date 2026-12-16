use anyhow::{Result, ensure};
use axum::{
    Router,
    extract::{Request, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    serve::Listener,
};
use serde::Deserialize;
use std::{
    collections::HashSet,
    fs,
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio::net::{TcpListener, UnixListener, UnixStream, unix::SocketAddr};

#[derive(Clone, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case", deny_unknown_fields)]
pub enum Access {
    Loopback {},
    TrustedProxy {
        socket: PathBuf,
        #[serde(default)]
        proxy_uid: u32,
        origin: String,
        admins: Vec<String>,
    },
}

struct ProxyListener {
    socket: UnixListener,
    uid: u32,
}

impl Listener for ProxyListener {
    type Io = UnixStream;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (UnixStream, SocketAddr) {
        loop {
            let (stream, addr) = Listener::accept(&mut self.socket).await;
            if stream.peer_cred().is_ok_and(|cred| cred.uid() == self.uid) {
                return (stream, addr);
            }
        }
    }

    fn local_addr(&self) -> std::io::Result<SocketAddr> {
        self.socket.local_addr()
    }
}

fn bind(path: &Path, uid: u32) -> Result<ProxyListener> {
    let owner = rustix::process::geteuid().as_raw();
    ensure!(
        uid == 0 || uid == owner,
        "proxy must run as root or service owner"
    );
    ensure!(path.is_absolute(), "absolute socket path required");
    let parent = path
        .parent()
        .ok_or_else(|| anyhow::anyhow!("invalid socket path"))?;
    let meta = fs::symlink_metadata(parent)?;
    ensure!(
        meta.is_dir()
            && meta.uid() == owner
            && meta.mode() & 0o777 == 0o700
            && parent.canonicalize()? == parent,
        "socket requires a private, service-owned 0700 directory"
    );
    // Never unlink an existing path. systemd manages the runtime directory.
    let socket = UnixListener::bind(path)?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    Ok(ProxyListener { socket, uid })
}

impl Access {
    pub async fn serve(self, app: Router, registry: Arc<crate::Registry>) -> Result<()> {
        self.validate()?;
        let policy = Arc::new(self);
        let app = app.layer(middleware::from_fn_with_state(policy.clone(), guard));
        match &*policy {
            Self::Loopback {} => {
                let listener = TcpListener::bind(("127.0.0.1", 8080)).await?;
                eprintln!("WARNING: unauthenticated development only at http://127.0.0.1:8080");
                crate::serve(listener, app, registry).await
            }
            Self::TrustedProxy {
                socket, proxy_uid, ..
            } => {
                let listener = bind(socket, *proxy_uid)?;
                let result = crate::serve(listener, app, registry).await;
                fs::remove_file(socket)?;
                result
            }
        }
    }

    fn validate(&self) -> Result<()> {
        if let Self::TrustedProxy { origin, admins, .. } = self {
            let url = reqwest::Url::parse(origin)?;
            ensure!(
                url.scheme() == "https" && url.origin().ascii_serialization() == *origin,
                "expected canonical HTTPS origin"
            );
            let mut seen = HashSet::new();
            ensure!(
                !admins.is_empty()
                    && admins.iter().all(|login| !login.is_empty()
                        && login
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"@._+-".contains(&b))
                        && seen.insert(login)),
                "invalid or duplicate administrator login"
            );
        }
        Ok(())
    }

    fn allows(&self, request: &Request) -> bool {
        let headers = request.headers();
        let single = |name: &str| {
            let mut values = headers.get_all(name).iter();
            match (values.next(), values.next()) {
                (None, _) => Ok(None),
                (Some(value), None) => value.to_str().map(Some).map_err(|_| ()),
                _ => Err(()),
            }
        };
        let origin = match self {
            Self::Loopback {} => {
                if single("host") != Ok(Some("127.0.0.1:8080")) {
                    return false;
                }
                "http://127.0.0.1:8080"
            }
            Self::TrustedProxy { origin, admins, .. } => {
                let Ok(Some(login)) = single("tailscale-user-login") else {
                    return false;
                };
                if !admins.iter().any(|admin| admin == login) {
                    return false;
                }
                origin.as_str()
            }
        };
        let site = single("sec-fetch-site");
        let supplied_origin = single("origin");
        if !matches!(site, Ok(None | Some("same-origin" | "none")))
            || supplied_origin != Ok(None) && supplied_origin != Ok(Some(origin))
        {
            return false;
        }
        // State-changing requests (e.g. PUT/DELETE /api/layout) always require
        // explicit X-Dextop: 1 and strict same-origin headers.
        if !matches!(
            *request.method(),
            axum::http::Method::GET | axum::http::Method::HEAD
        ) {
            return matches!(site, Ok(None | Some("same-origin")))
                && single("x-dextop") == Ok(Some("1"));
        }
        // Only same-origin fetches can trigger providers. Non-browser clients
        // can opt in explicitly. Cross-origin preflights never receive CORS.
        !request.uri().path().starts_with("/api/data/")
            || site == Ok(Some("same-origin"))
            || single("x-dextop") == Ok(Some("1"))
    }
}

async fn guard(State(policy): State<Arc<Access>>, request: Request, next: Next) -> Response {
    let mut response = if policy.allows(&request) {
        next.run(request).await
    } else {
        StatusCode::FORBIDDEN.into_response()
    };
    let headers: &mut HeaderMap = response.headers_mut();
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("frame-ancestors 'none'"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        "cross-origin-resource-policy",
        HeaderValue::from_static("same-origin"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reject_unsafe_policy() {
        assert!(toml::from_str::<Access>("mode = 'loopback'\nadmins = []").is_err());
        for (origin, admins) in [
            ("http://example.invalid", "['admin']"),
            ("https://example.invalid/path", "['admin']"),
            ("https://example.invalid", "[]"),
            ("https://example.invalid", "['']"),
            ("https://example.invalid", "['*']"),
            ("https://example.invalid", "['admin','admin']"),
            ("https://example.invalid", "['admin,other']"),
        ] {
            let policy: Access = toml::from_str(&format!(
                "mode = 'trusted_proxy'\nsocket = '/run/test.sock'\norigin = '{origin}'\nadmins = {admins}"
            )).unwrap();
            assert!(policy.validate().is_err());
        }
        let policy = Access::Loopback {};
        for (host, allowed) in [("evil.invalid", false), ("127.0.0.1:8080", true)] {
            let req = Request::builder()
                .header("host", host)
                .header("tailscale-user-login", "admin")
                .body(axum::body::Body::empty())
                .unwrap();
            assert_eq!(policy.allows(&req), allowed);
        }
    }

    #[tokio::test]
    async fn socket_permissions_and_peer_identity() {
        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("test.sock");
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o755)).unwrap();
        assert!(bind(&socket, 0).is_err());
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o700)).unwrap();
        fs::write(&socket, "keep").unwrap();
        assert!(bind(&socket, 0).is_err());
        assert_eq!(fs::read_to_string(&socket).unwrap(), "keep");
        fs::remove_file(&socket).unwrap();
        let mut listener = bind(&socket, 0).unwrap();
        listener.uid = rustix::process::geteuid().as_raw().wrapping_add(1);
        let _client = UnixStream::connect(&socket).await.unwrap();
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(100), listener.accept())
                .await
                .is_err()
        );
    }
}
