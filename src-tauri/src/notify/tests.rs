use super::*;

fn payload() -> NotificationNavigatePayload {
    NotificationNavigatePayload {
        project_id: Some("p1".into()),
        task_id: "t1".into(),
        node_id: "n1".into(),
    }
}

fn independent_payload() -> NotificationNavigatePayload {
    NotificationNavigatePayload {
        project_id: None,
        task_id: "t-ind".into(),
        node_id: "n-ind".into(),
    }
}

#[test]
fn click_event_serializes_flattened_with_optional_payload() {
    let plain = serde_json::to_value(NotificationClickEvent {
        batch_id: "b-1".into(),
        payload: None,
    })
    .expect("json");
    assert_eq!(plain, serde_json::json!({ "batchId": "b-1" }));

    let with_payload = serde_json::to_value(NotificationClickEvent {
        batch_id: "b-1".into(),
        payload: Some(payload()),
    })
    .expect("json");
    assert_eq!(
        with_payload,
        serde_json::json!({
            "batchId": "b-1",
            "project_id": "p1",
            "task_id": "t1",
            "node_id": "n1"
        })
    );

    let independent = serde_json::to_value(NotificationClickEvent {
        batch_id: "b-2".into(),
        payload: Some(independent_payload()),
    })
    .expect("json");
    assert_eq!(
        independent,
        serde_json::json!({
            "batchId": "b-2",
            "project_id": null,
            "task_id": "t-ind",
            "node_id": "n-ind"
        })
    );
}

#[test]
fn validates_optional_navigate_payload_from_tauri_host() {
    let valid = serde_json::json!({ "project_id": "p", "task_id": "t", "node_id": "n" });
    assert_eq!(
        NotificationNavigatePayload::from_value(Some(&valid)),
        Some(NotificationNavigatePayload {
            project_id: Some("p".into()),
            task_id: "t".into(),
            node_id: "n".into()
        })
    );
    let expected_independent = Some(NotificationNavigatePayload {
        project_id: None,
        task_id: "t".into(),
        node_id: "n".into(),
    });
    for without_project in [
        serde_json::json!({ "project_id": null, "task_id": "t", "node_id": "n" }),
        serde_json::json!({ "task_id": "t", "node_id": "n" }),
        serde_json::json!({ "project_id": "", "task_id": "t", "node_id": "n" }),
    ] {
        assert_eq!(
            NotificationNavigatePayload::from_value(Some(&without_project)),
            expected_independent,
            "{without_project}"
        );
    }
    for invalid in [
        serde_json::Value::Null,
        serde_json::json!(42),
        serde_json::json!({ "project_id": "p", "task_id": "t" }),
        serde_json::json!({ "project_id": "p", "node_id": "n" }),
        serde_json::json!({ "project_id": "p", "task_id": "", "node_id": "n" }),
        serde_json::json!({ "task_id": "t", "node_id": "" }),
        serde_json::json!({ "project_id": 42, "task_id": "t", "node_id": "n" }),
    ] {
        assert_eq!(
            NotificationNavigatePayload::from_value(Some(&invalid)),
            None,
            "{invalid}"
        );
    }
    assert_eq!(NotificationNavigatePayload::from_value(None), None);
}

#[test]
fn independent_task_payload_survives_settling_queue_and_startup_window() {
    let queue = ClickQueue::default();
    queue.remember_payload("b-ind", independent_payload());
    assert_eq!(queue.enqueue_or_emit("b-ind".into()), ClickDelivery::Queued);
    let generation = queue.on_page_load_finished().expect("settling");
    let loaded_at = Instant::now();
    assert_eq!(
        queue.finish_settling_at(generation, loaded_at),
        vec![QueuedClick {
            batch_id: "b-ind".into(),
            payload: Some(independent_payload()),
        }]
    );
    assert_eq!(
        queue.enqueue_or_emit_at("b-ind".into(), loaded_at + Duration::from_millis(10)),
        ClickDelivery::EmitNow(Some(independent_payload()))
    );
}

#[test]
fn clicks_during_settling_flush_in_order_with_persisted_payload() {
    let queue = ClickQueue::default();
    queue.remember_payload("b1", payload());
    assert_eq!(queue.enqueue_or_emit("b1".into()), ClickDelivery::Queued);
    let generation = queue.on_page_load_finished().expect("settling");
    // Arriving after `Finished` but before the settle delay must NOT emit early.
    assert_eq!(queue.enqueue_or_emit("b2".into()), ClickDelivery::Queued);
    assert_eq!(
        queue.finish_settling(generation),
        vec![
            QueuedClick {
                batch_id: "b1".into(),
                payload: Some(payload())
            },
            QueuedClick {
                batch_id: "b2".into(),
                payload: None
            },
        ]
    );
    assert_eq!(
        queue.enqueue_or_emit("b3".into()),
        ClickDelivery::EmitNow(None)
    );
}

#[test]
fn loaded_click_within_startup_window_attaches_remembered_payload() {
    let queue = ClickQueue::default();
    queue.remember_payload("b1", payload());
    let generation = queue.on_page_load_finished().expect("settling");
    let loaded_at = Instant::now();
    assert!(queue.finish_settling_at(generation, loaded_at).is_empty());

    let delivery = queue.enqueue_or_emit_at(
        "b1".into(),
        loaded_at + STARTUP_PAYLOAD_WINDOW - Duration::from_millis(1),
    );
    assert_eq!(delivery, ClickDelivery::EmitNow(Some(payload())));
    // Non-consuming lookup and saturating `now < loaded_at` skew stay inside the window.
    assert_eq!(
        queue.enqueue_or_emit_at(
            "b1".into(),
            loaded_at + STARTUP_PAYLOAD_WINDOW - Duration::from_millis(1),
        ),
        ClickDelivery::EmitNow(Some(payload()))
    );
    assert_eq!(
        queue.enqueue_or_emit_at("b1".into(), loaded_at - Duration::from_millis(1)),
        ClickDelivery::EmitNow(Some(payload()))
    );
    let ClickDelivery::EmitNow(payload) = delivery else {
        unreachable!("asserted EmitNow above");
    };
    let event = serde_json::to_value(NotificationClickEvent {
        batch_id: "b1".into(),
        payload,
    })
    .expect("json");
    assert_eq!(
        event,
        serde_json::json!({
            "batchId": "b1",
            "project_id": "p1",
            "task_id": "t1",
            "node_id": "n1"
        })
    );
}

#[test]
fn loaded_click_at_or_after_startup_window_emits_batch_id_only() {
    let queue = ClickQueue::default();
    queue.remember_payload("b1", payload());
    let generation = queue.on_page_load_finished().expect("settling");
    let loaded_at = Instant::now();
    queue.finish_settling_at(generation, loaded_at);

    for elapsed in [STARTUP_PAYLOAD_WINDOW, Duration::from_secs(30)] {
        let ClickDelivery::EmitNow(payload) =
            queue.enqueue_or_emit_at("b1".into(), loaded_at + elapsed)
        else {
            panic!("expected immediate delivery at {elapsed:?}");
        };
        assert_eq!(payload, None, "elapsed {elapsed:?}");
        let event = serde_json::to_value(NotificationClickEvent {
            batch_id: "b1".into(),
            payload,
        })
        .expect("json");
        assert_eq!(event, serde_json::json!({ "batchId": "b1" }));
    }
}

#[test]
fn loaded_click_within_startup_window_without_payload_emits_none() {
    let queue = ClickQueue::default();
    let generation = queue.on_page_load_finished().expect("settling");
    let loaded_at = Instant::now();
    queue.finish_settling_at(generation, loaded_at);

    assert_eq!(
        queue.enqueue_or_emit_at("b-unknown".into(), loaded_at),
        ClickDelivery::EmitNow(None)
    );
}

#[test]
fn reload_restarts_startup_window_and_stale_settle_keeps_second_loaded_at() {
    let queue = ClickQueue::default();
    queue.remember_payload("b1", payload());
    let first = queue.on_page_load_finished().expect("first");
    let first_loaded_at = Instant::now();
    queue.finish_settling_at(first, first_loaded_at);
    assert_eq!(
        queue.enqueue_or_emit_at("b1".into(), first_loaded_at + STARTUP_PAYLOAD_WINDOW),
        ClickDelivery::EmitNow(None),
        "first window expired"
    );

    queue.on_page_load_started();
    assert_eq!(
        queue.enqueue_or_emit_at("b1".into(), first_loaded_at + STARTUP_PAYLOAD_WINDOW),
        ClickDelivery::Queued
    );
    let second = queue.on_page_load_finished().expect("second");
    assert_ne!(first, second);
    let second_loaded_at = first_loaded_at + Duration::from_secs(10);
    assert_eq!(
        queue.finish_settling_at(second, second_loaded_at),
        vec![QueuedClick {
            batch_id: "b1".into(),
            payload: Some(payload()),
        }]
    );

    assert!(
        queue.finish_settling_at(first, first_loaded_at).is_empty(),
        "stale settle must not flush"
    );
    assert_eq!(
        queue.enqueue_or_emit_at(
            "b1".into(),
            second_loaded_at + STARTUP_PAYLOAD_WINDOW - Duration::from_millis(1),
        ),
        ClickDelivery::EmitNow(Some(payload())),
        "second window restarted and stale earlier timestamp ignored"
    );

    assert!(
        queue
            .finish_settling_at(first, second_loaded_at + Duration::from_secs(60))
            .is_empty(),
        "stale settle must not flush"
    );
    assert_eq!(
        queue.enqueue_or_emit_at("b1".into(), second_loaded_at + STARTUP_PAYLOAD_WINDOW),
        ClickDelivery::EmitNow(None),
        "stale later timestamp must not move loaded_at"
    );
}

#[test]
fn reload_during_settling_discards_stale_flush_and_keeps_clicks_for_new_load() {
    let queue = ClickQueue::default();
    queue.enqueue_or_emit("b1".into());
    let first = queue.on_page_load_finished().expect("first");
    queue.enqueue_or_emit("b2".into());
    queue.on_page_load_started();
    assert!(
        queue.finish_settling(first).is_empty(),
        "stale generation must not flush"
    );
    assert_eq!(queue.enqueue_or_emit("b3".into()), ClickDelivery::Queued);
    let second = queue.on_page_load_finished().expect("second");
    assert_ne!(first, second);
    let ids: Vec<String> = queue
        .finish_settling(second)
        .into_iter()
        .map(|click| click.batch_id)
        .collect();
    assert_eq!(ids, vec!["b1", "b2", "b3"]);
}

#[test]
fn queue_and_payload_store_are_bounded_fifo() {
    let queue = ClickQueue::default();
    for index in 0..(MAX_PENDING_CLICKS + 5) {
        queue.enqueue_or_emit(format!("b{index}"));
    }
    let generation = queue.on_page_load_finished().expect("settling");
    let drained = queue.finish_settling(generation);
    assert_eq!(drained.len(), MAX_PENDING_CLICKS);
    assert_eq!(
        drained.first().map(|click| click.batch_id.as_str()),
        Some("b5")
    );

    for index in 0..(MAX_REMEMBERED_PAYLOADS + 3) {
        let mut item = payload();
        item.node_id = format!("n{index}");
        queue.remember_payload(&format!("p{index}"), item);
    }
    queue.remember_payload("p3", payload());
    queue.on_page_load_started();
    queue.enqueue_or_emit("p0".into());
    queue.enqueue_or_emit("p3".into());
    let next = queue.on_page_load_finished().expect("settling");
    let flushed = queue.finish_settling(next);
    assert_eq!(flushed[0].payload, None, "oldest payload evicted");
    assert_eq!(
        flushed[1].payload,
        Some(payload()),
        "re-remembered payload kept"
    );
}

#[cfg(not(target_os = "macos"))]
#[test]
fn maps_permission_states_to_web_values() {
    assert_eq!(map_permission_state(PermissionState::Granted), "granted");
    assert_eq!(map_permission_state(PermissionState::Denied), "denied");
    assert_eq!(map_permission_state(PermissionState::Prompt), "default");
    assert_eq!(
        map_permission_state(PermissionState::PromptWithRationale),
        "default"
    );
}

#[cfg(target_os = "macos")]
mod macos_permission {
    use objc2_user_notifications::UNAuthorizationStatus;

    use super::super::macos::{map_authorization_status, permission, request_permission};

    #[test]
    fn maps_authorization_status_to_web_values() {
        let cases = [
            (UNAuthorizationStatus::Authorized, "granted"),
            (UNAuthorizationStatus::Provisional, "granted"),
            (UNAuthorizationStatus::Ephemeral, "granted"),
            (UNAuthorizationStatus::Denied, "denied"),
            (UNAuthorizationStatus::NotDetermined, "default"),
            (UNAuthorizationStatus(99), "default"),
        ];
        for (status, expected) in cases {
            assert_eq!(map_authorization_status(status), expected, "{status:?}");
        }
    }

    // `cargo test` runs unbundled: both calls must short-circuit before touching
    // `UNUserNotificationCenter` (which would abort the process with an ObjC exception).
    #[test]
    fn unbundled_process_short_circuits_without_touching_notification_center() {
        assert_eq!(permission(), "granted");
        assert_eq!(request_permission(), "granted");
    }
}
