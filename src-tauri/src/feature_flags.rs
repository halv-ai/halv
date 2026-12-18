//! Downloads the manifest of the remote feature flag off switch. The webview
//! cannot use the network (its content security policy allows only IPC), so
//! Rust downloads the manifest and src/remoteFeatureFlags.ts validates it.
//!
//! The manifest is a prerelease asset of halv-ai/halv. A release download
//! sends no cache, unlike raw.githubusercontent.com (5 minutes), and has no
//! hourly limit for an app without a login, unlike api.github.com.

use std::time::Duration;

use reqwest::{redirect, Client, StatusCode, Url};
use serde::Serialize;

pub const FEATURE_FLAG_MANIFEST_URL: &str =
    "https://github.com/halv-ai/halv/releases/download/feature-flags/feature-flags.json";
/// The same limit as REMOTE_FLAGS_MAX_BYTES in src/remoteFeatureFlags.ts.
pub const FEATURE_FLAG_MANIFEST_MAX_BYTES: usize = 16 * 1024;
const FEATURE_FLAG_MANIFEST_TIMEOUT: Duration = Duration::from_secs(10);
const FEATURE_FLAG_MANIFEST_MAX_REDIRECTS: usize = 3;
/// GitHub sends a release download to a signed address on one of these hosts.
const FEATURE_FLAG_MANIFEST_HOSTS: &[&str] = &[
    "github.com",
    "release-assets.githubusercontent.com",
    "objects.githubusercontent.com",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum FeatureFlagManifestFetch {
    Fetched { body: String },
    Unavailable { reason: String },
}

fn unavailable(reason: impl Into<String>) -> FeatureFlagManifestFetch {
    FeatureFlagManifestFetch::Unavailable {
        reason: reason.into(),
    }
}

/// The manifest goes only over HTTPS, and only to GitHub release hosts.
fn manifest_host_allowed(url: &Url) -> bool {
    url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url
            .host_str()
            .is_some_and(|host| FEATURE_FLAG_MANIFEST_HOSTS.contains(&host))
}

fn manifest_redirect_policy() -> redirect::Policy {
    redirect::Policy::custom(|attempt| {
        if attempt.previous().len() > FEATURE_FLAG_MANIFEST_MAX_REDIRECTS {
            attempt.error("too many redirects")
        } else if manifest_host_allowed(attempt.url()) {
            attempt.follow()
        } else {
            attempt.error("a redirect left the GitHub release hosts")
        }
    })
}

fn manifest_client() -> Result<Client, reqwest::Error> {
    Client::builder()
        .user_agent(format!("halv/{}", env!("CARGO_PKG_VERSION")))
        .https_only(true)
        .redirect(manifest_redirect_policy())
        .timeout(FEATURE_FLAG_MANIFEST_TIMEOUT)
        .build()
}

/// Downloads the manifest from `url`. The body stops at the size limit, so a
/// large or endless answer cannot fill the memory.
async fn fetch_manifest(client: &Client, url: &str) -> FeatureFlagManifestFetch {
    let mut response = match client.get(url).send().await {
        Ok(response) => response,
        Err(error) => return unavailable(format!("the download failed: {}", error.without_url())),
    };
    if response.status() != StatusCode::OK {
        return unavailable(format!("the server answered {}", response.status()));
    }
    if response
        .content_length()
        .is_some_and(|length| length > FEATURE_FLAG_MANIFEST_MAX_BYTES as u64)
    {
        return unavailable("the manifest is larger than the limit");
    }
    let mut body = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                if body.len() + chunk.len() > FEATURE_FLAG_MANIFEST_MAX_BYTES {
                    return unavailable("the manifest is larger than the limit");
                }
                body.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(error) => {
                return unavailable(format!("the download stopped: {}", error.without_url()))
            }
        }
    }
    match String::from_utf8(body) {
        Ok(body) => FeatureFlagManifestFetch::Fetched { body },
        Err(_) => unavailable("the manifest is not UTF-8"),
    }
}

/// The address is fixed here, so the webview cannot make Halv download
/// anything else.
#[tauri::command]
pub async fn feature_flag_manifest_fetch() -> FeatureFlagManifestFetch {
    match manifest_client() {
        Ok(client) => fetch_manifest(&client, FEATURE_FLAG_MANIFEST_URL).await,
        Err(error) => unavailable(format!("the download client failed: {error}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    /// Answers each request with the next raw HTTP response, then stops.
    fn serve(responses: Vec<Vec<u8>>) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").expect("test server should bind");
        let address = listener.local_addr().expect("test server address");
        std::thread::spawn(move || {
            for response in responses {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let mut buffer = [0_u8; 4096];
                let _ = stream.read(&mut buffer);
                let _ = stream.write_all(&response);
            }
        });
        format!("http://{address}/feature-flags.json")
    }

    fn response(status: &str, headers: &str, body: &[u8]) -> Vec<u8> {
        let mut bytes = format!(
            "HTTP/1.1 {status}\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        )
        .into_bytes();
        bytes.extend_from_slice(body);
        bytes
    }

    fn test_client() -> Client {
        Client::builder()
            .redirect(redirect::Policy::none())
            .timeout(Duration::from_secs(5))
            .build()
            .expect("test client")
    }

    #[test]
    fn the_manifest_address_is_an_allowed_https_github_release() {
        let url = Url::parse(FEATURE_FLAG_MANIFEST_URL).expect("manifest URL");
        assert!(manifest_host_allowed(&url));
        assert!(url.path().starts_with("/halv-ai/halv/releases/download/"));
    }

    #[test]
    fn only_https_github_release_hosts_are_allowed() {
        for allowed in [
            "https://github.com/halv-ai/halv/releases/download/feature-flags/feature-flags.json",
            "https://release-assets.githubusercontent.com/github-production-release-asset/1?sig=x",
            "https://objects.githubusercontent.com/github-production-release-asset/1",
        ] {
            assert!(
                manifest_host_allowed(&Url::parse(allowed).unwrap()),
                "{allowed}"
            );
        }
        for refused in [
            "http://github.com/halv-ai/halv/releases/download/feature-flags/feature-flags.json",
            "https://github.com:8443/halv-ai/halv/releases/download/feature-flags/feature-flags.json",
            "https://user:pass@github.com/halv-ai/halv/releases/download/feature-flags/feature-flags.json",
            "https://github.com.example.com/feature-flags.json",
            "https://raw.githubusercontent.com/halv-ai/halv/main/feature-flags.json",
            "https://example.com/feature-flags.json",
            "file:///etc/passwd",
        ] {
            assert!(!manifest_host_allowed(&Url::parse(refused).unwrap()), "{refused}");
        }
    }

    #[tokio::test]
    async fn a_200_answer_gives_the_body() {
        let body = br#"{"schema":1,"revision":2,"flags":{"agentChat":false}}"#;
        let url = serve(vec![response("200 OK", "", body)]);
        assert_eq!(
            fetch_manifest(&test_client(), &url).await,
            FeatureFlagManifestFetch::Fetched {
                body: String::from_utf8(body.to_vec()).unwrap()
            }
        );
    }

    #[tokio::test]
    async fn a_missing_manifest_or_a_server_error_is_unavailable() {
        for status in ["404 Not Found", "500 Internal Server Error", "302 Found"] {
            let url = serve(vec![response(
                status,
                "Location: https://example.com/\r\n",
                b"",
            )]);
            let result = fetch_manifest(&test_client(), &url).await;
            assert!(
                matches!(&result, FeatureFlagManifestFetch::Unavailable { reason } if reason.contains("answered")),
                "{status}: {result:?}"
            );
        }
    }

    #[tokio::test]
    async fn a_body_above_the_limit_is_unavailable() {
        let large = vec![b' '; FEATURE_FLAG_MANIFEST_MAX_BYTES + 1];
        let url = serve(vec![response("200 OK", "", &large)]);
        assert_eq!(
            fetch_manifest(&test_client(), &url).await,
            unavailable("the manifest is larger than the limit")
        );
    }

    #[tokio::test]
    async fn a_body_without_a_length_stops_at_the_limit() {
        let mut chunked =
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n".to_vec();
        for _ in 0..5 {
            let chunk = vec![b' '; 4096];
            chunked.extend_from_slice(format!("{:x}\r\n", chunk.len()).as_bytes());
            chunked.extend_from_slice(&chunk);
            chunked.extend_from_slice(b"\r\n");
        }
        chunked.extend_from_slice(b"0\r\n\r\n");
        let url = serve(vec![chunked]);
        assert_eq!(
            fetch_manifest(&test_client(), &url).await,
            unavailable("the manifest is larger than the limit")
        );
    }

    #[tokio::test]
    async fn a_body_that_is_not_utf8_is_unavailable() {
        let url = serve(vec![response("200 OK", "", &[0xff, 0xfe, 0x00])]);
        assert_eq!(
            fetch_manifest(&test_client(), &url).await,
            unavailable("the manifest is not UTF-8")
        );
    }

    #[tokio::test]
    async fn the_app_client_refuses_plain_http() {
        let client = manifest_client().expect("manifest client");
        let url = serve(vec![response("200 OK", "", b"{}")]);
        assert!(matches!(
            fetch_manifest(&client, &url).await,
            FeatureFlagManifestFetch::Unavailable { .. }
        ));
    }

    #[test]
    fn the_result_reaches_the_webview_as_a_tagged_object() {
        assert_eq!(
            serde_json::to_value(FeatureFlagManifestFetch::Fetched { body: "{}".into() }).unwrap(),
            serde_json::json!({ "kind": "fetched", "body": "{}" })
        );
        assert_eq!(
            serde_json::to_value(unavailable("offline")).unwrap(),
            serde_json::json!({ "kind": "unavailable", "reason": "offline" })
        );
    }
}
