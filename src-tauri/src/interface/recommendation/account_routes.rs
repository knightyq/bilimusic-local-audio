//! Exercise the real account adapter and form encoding against a local upstream.
//! No device database, network account or live service is involved.
use super::*;
use crate::infrastructure::plugins::application_service_route;
use axum::{
    Form, Json, Router,
    http::{HeaderMap, Method, Uri},
};
use serde_json::json;
use std::{collections::BTreeMap, path::Path, sync::Arc};
use tokio::net::TcpListener;

fn sample(path: &str, form: &BTreeMap<String, String>) -> Value {
    // Each service has its own response shape. Include fields that must be
    // discarded both at the top level and inside the retained records.
    let song =
        json!({"id":42,"name":"Song","ar":[{"name":"Artist","token":"hidden"}],"url":"stream"});
    let album =
        json!({"id":105,"name":"Album","artists":[{"name":"Artist","token":"hidden"}],"paid":true});
    let artist = json!({"id":7,"name":"Artist","musicSize":3,"account":"hidden"});
    let playlist = json!({"id":8,"name":"List","trackCount":2,"creator":{"nickname":"hidden"}});
    let mut data = match path {
        "/api/nuser/account/get" => {
            json!({"profile":{"userId":67890,"nickname":"me","avatarUrl":"cover","phone":"hidden"}})
        }
        "/api/v1/cloud/get" => {
            json!({"count":1,"hasMore":false,"data":[{"songId":41,"simpleSong":song,"fileName":"hidden"}]})
        }
        "/api/user/playlist" => json!({"more":false,"playlist":[playlist]}),
        "/api/song/like/get" => json!({"ids":[42,43],"uid":67890}),
        "/api/v1/play/record" => match form["type"].as_str() {
            "1" => json!({"weekData":[{"song":song,"playCount":10,"ip":"hidden"}]}),
            "0" => json!({"allData":[{"song":song,"score":98,"ip":"hidden"}]}),
            _ => panic!("invalid rank type"),
        },
        "/api/artist/sublist" => json!({"hasMore":true,"count":2,"data":[artist]}),
        "/api/album/sublist" => json!({"hasMore":false,"count":1,"data":[album]}),
        "/api/v6/playlist/detail" => {
            json!({"playlist":{"trackIds":[{"id":42,"token":"hidden"}],"tracks":[song],"subscribers":[1]}})
        }
        "/api/v3/song/detail" => json!({"songs":[song],"privileges":[{"fee":1}]}),
        "/api/v1/album/105" => json!({"album":album,"songs":[song]}),
        "/api/v1/artist/songs" => json!({"songs":[song],"total":1,"more":false}),
        "/api/v3/discovery/recommend/songs" => {
            json!({"data":{"dailySongs":[song],"order":"hidden"}})
        }
        "/api/v1/discovery/recommend/resource" => json!({"recommend":[playlist]}),
        "/api/v1/radio/get" => json!({"data":[song],"fmToken":"hidden"}),
        "/api/v1/discovery/simiSong" => json!({"songs":[song],"copyright":"hidden"}),
        "/api/toplist" => json!({"list":[playlist],"internal":"hidden"}),
        "/api/cloudsearch/pc" => match form["type"].as_str() {
            "1" => json!({"result":{"songs":[song],"songCount":1,"searchToken":"hidden"}}),
            "10" => json!({"result":{"albums":[album],"albumCount":1,"searchToken":"hidden"}}),
            "100" => json!({"result":{"artists":[artist],"artistCount":1,"searchToken":"hidden"}}),
            "1000" => {
                json!({"result":{"playlists":[playlist],"playlistCount":1,"searchToken":"hidden"}})
            }
            _ => panic!("invalid search type"),
        },
        _ => panic!("unexpected endpoint"),
    };
    data["code"] = json!(200);
    data["url"] = json!(path);
    data["form"] = json!(form);
    data["cookie"] = json!("hidden");
    data
}

fn expected(id: &str, params: &Value) -> Value {
    let song = json!({"id":42,"name":"Song","ar":[{"name":"Artist"}]});
    let artist = json!({"id":7,"name":"Artist","musicSize":3});
    let album = json!({"id":105,"name":"Album","artists":[{"name":"Artist"}]});
    let playlist = json!({"id":8,"name":"List","trackCount":2});
    match id {
        "account-profile" => {
            json!({"profile":{"userId":67890,"nickname":"me","avatarUrl":"cover"}})
        }
        "cloud-songs" => {
            json!({"count":1,"hasMore":false,"data":[{"songId":41,"simpleSong":song}]})
        }
        "user-playlists" => json!({"more":false,"playlist":[playlist]}),
        "liked-songs" => json!({"ids":[42,43]}),
        "recent-songs" if params["type"] == 1 => json!({"weekData":[{"song":song,"playCount":10}]}),
        "recent-songs" => json!({"allData":[{"song":song,"score":98}]}),
        "sub-artists" => json!({"hasMore":true,"count":2,"data":[artist]}),
        "sub-albums" => json!({"hasMore":false,"count":1,"data":[album]}),
        "playlist-detail" => json!({"playlist":{"trackIds":[{"id":42}],"tracks":[song]}}),
        "song-detail" | "similar-songs" => json!({"songs":[song]}),
        "album-detail" => json!({"album":album,"songs":[song]}),
        "artist-songs" => json!({"songs":[song],"total":1,"more":false}),
        "daily-songs" => json!({"data":{"dailySongs":[song]}}),
        "daily-playlists" => json!({"recommend":[playlist]}),
        "personal-fm" => json!({"data":[song]}),
        "toplist" => json!({"list":[playlist]}),
        "search" => match params["type"].as_i64().unwrap() {
            1 => json!({"result":{"songs":[song],"songCount":1}}),
            10 => json!({"result":{"albums":[album],"albumCount":1}}),
            100 => json!({"result":{"artists":[artist],"artistCount":1}}),
            1000 => json!({"result":{"playlists":[playlist],"playlistCount":1}}),
            _ => panic!("missing search fixture"),
        },
        _ => panic!("missing expected route fields"),
    }
}

#[test]
fn plugins_cannot_supply_an_account_uid() {
    for name in [
        "netease.user-playlists",
        "netease.liked-songs",
        "netease.recent-songs",
    ] {
        let route = application_service_route(name).unwrap();
        let input = json!({"uid":"12345"});
        assert_eq!(
            route.prepare(None, input.as_object().unwrap()).unwrap_err(),
            crate::infrastructure::plugins::RouteError::Denied
        );
        assert!(
            route
                .prepare(None, &Default::default())
                .unwrap()
                .bind_account(None)
                .is_none()
        );
    }
}

#[tokio::test]
async fn http_success_never_turns_account_read_errors_into_empty_data() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let provider =
        NeteaseProvider::with_origin(&format!("http://{}", listener.local_addr().unwrap()))
            .unwrap();
    let app = Router::new().fallback(|Form(form): Form<BTreeMap<String, String>>| async move {
        let mut data = json!({"data":[]});
        if let Ok(code) = form["status"].parse::<i64>() {
            data["code"] = json!(code);
        }
        Json(data)
    });
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    for (status, code) in [
        ("404", "netease_protocol_error"),
        ("500", "netease_unavailable"),
        ("missing", "netease_protocol_error"),
        ("-101", "netease_auth_required"),
        ("301", "netease_auth_required"),
        ("429", "netease_rate_limited"),
        ("-460", "netease_risk_blocked"),
        ("8821", "netease_verification_required"),
    ] {
        let error = provider
            .authenticated_form(
                "/api/v1/cloud/get",
                "local-mock",
                "nonce",
                [("status", status)],
            )
            .await
            .unwrap_err();
        assert_eq!(CommandError::netease(error).code, code);
    }
    server.abort();
}

#[tokio::test]
async fn account_routes_bind_the_saved_provider_id_and_project_only_public_response_fields() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let database = RecommendationDatabase::open_path(Path::new(":memory:")).unwrap();
    recommendation_store::insert_source(
        &mut database.lock().unwrap(),
        &NewSource {
            id: "internal-source",
            provider: "netease",
            provider_uid: "67890",
            nickname: "test",
            name: "test",
            cookie: "local-mock",
            csrf: "nonce",
            credential_token: "first",
            terms_accepted_at: None,
            now: 1,
        },
    )
    .unwrap();
    let state = Arc::new(RecommendationState {
        database: Ok(database),
        provider: Ok(NeteaseProvider::with_origin(&origin).unwrap()),
        web_login: Mutex::default(),
        web_login_cancel: tokio::sync::Notify::new(),
    });
    let upstream = state.clone();
    let app = Router::new().fallback(
        move |method: Method,
              uri: Uri,
              headers: HeaderMap,
              Form(form): Form<BTreeMap<String, String>>| {
            let state = upstream.clone();
            async move {
                assert_eq!(method, Method::POST);
                assert_eq!(headers["cookie"], "MUSIC_U=local-mock; __csrf=nonce");
                assert_eq!(form["csrf_token"], "nonce");
                if form.get("s").is_some_and(|value| value == "rotate") {
                    // Simulate a re-login to the same UID while the upstream request is running.
                    state
                        .database()
                        .unwrap()
                        .lock()
                        .unwrap()
                        .execute(
                            "UPDATE recommendation_sources SET credential_token='next'",
                            [],
                        )
                        .unwrap();
                }
                Json(sample(uri.path(), &form))
            }
        },
    );
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    for (id, path, params, required) in [
        ("account-profile", "nuser/account/get", json!({}), json!({})),
        (
            "cloud-songs",
            "v1/cloud/get",
            json!({"limit":200,"offset":100000}),
            json!({"limit":"200","offset":"100000"}),
        ),
        (
            "user-playlists",
            "user/playlist",
            json!({}),
            json!({"uid":"67890","limit":"200","offset":"0","includeVideo":"false"}),
        ),
        (
            "liked-songs",
            "song/like/get",
            json!({}),
            json!({"uid":"67890"}),
        ),
        (
            "recent-songs",
            "v1/play/record",
            json!({}),
            json!({"uid":"67890","type":"0"}),
        ),
        (
            "recent-songs",
            "v1/play/record",
            json!({"type":1}),
            json!({"uid":"67890","type":"1"}),
        ),
        (
            "sub-artists",
            "artist/sublist",
            json!({}),
            json!({"total":"true"}),
        ),
        (
            "sub-albums",
            "album/sublist",
            json!({}),
            json!({"total":"true"}),
        ),
        (
            "playlist-detail",
            "v6/playlist/detail",
            json!({"id":105}),
            json!({"id":"105","n":"200","s":"0"}),
        ),
        (
            "song-detail",
            "v3/song/detail",
            json!({"c":[{"id":42},{"id":43}]}),
            json!({"c":r#"[{"id":42},{"id":43}]"#}),
        ),
        (
            "album-detail",
            "v1/album/105",
            json!({"id":"105"}),
            json!({}),
        ),
        (
            "artist-songs",
            "v1/artist/songs",
            json!({"id":105,"order":"time"}),
            json!({"id":"105","order":"time"}),
        ),
        (
            "daily-songs",
            "v3/discovery/recommend/songs",
            json!({}),
            json!({"limit":"30"}),
        ),
        (
            "daily-playlists",
            "v1/discovery/recommend/resource",
            json!({}),
            json!({}),
        ),
        ("personal-fm", "v1/radio/get", json!({}), json!({})),
        (
            "similar-songs",
            "v1/discovery/simiSong",
            json!({"songid":42}),
            json!({"songid":"42"}),
        ),
        ("toplist", "toplist", json!({}), json!({})),
        (
            "search",
            "cloudsearch/pc",
            json!({"s":"test","type":10}),
            json!({"s":"test","type":"10"}),
        ),
        (
            "search",
            "cloudsearch/pc",
            json!({"s":"test","type":100}),
            json!({"s":"test","type":"100"}),
        ),
        (
            "search",
            "cloudsearch/pc",
            json!({"s":"test","type":1000}),
            json!({"s":"test","type":"1000"}),
        ),
        (
            "search",
            "cloudsearch/pc",
            json!({"s":"歌 & 声","type":1}),
            json!({"s":"歌 & 声","type":"1"}),
        ),
    ] {
        let route = application_service_route(&format!("netease.{id}")).unwrap();
        let read = route.prepare(None, params.as_object().unwrap()).unwrap();
        let raw = netease_account_read(&state, "internal-source", "first", read)
            .await
            .unwrap();
        assert_eq!(raw["url"], format!("/api/{path}"), "{id}");
        let form = &raw["form"];
        assert_eq!(form.get("uid"), required.get("uid"), "{id}");
        if id == "album-detail" {
            assert!(form.get("id").is_none());
        }
        for (name, value) in required.as_object().unwrap() {
            assert_eq!(&form[name], value, "{id}.{name}");
        }
        let out = route.filter_response(&raw).unwrap();
        assert_eq!(out, expected(id, &params), "{id}");
    }
    let route = application_service_route("netease.search").unwrap();
    let read = || {
        route
            .prepare(None, json!({"s":"rotate","type":"1"}).as_object().unwrap())
            .unwrap()
    };
    for _ in 0..2 {
        let stale = netease_account_read(&state, "internal-source", "first", read())
            .await
            .unwrap_err();
        assert_eq!(stale.code, "recommendation_source_changed");
    }
    server.abort();
}
