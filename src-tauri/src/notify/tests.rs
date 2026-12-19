use super::*;

#[test]
fn click_event_serializes_with_camel_case_batch_id() {
    let json = serde_json::to_value(NotificationClickEvent {
        batch_id: "b-1".into(),
    })
    .expect("json");
    assert_eq!(json, serde_json::json!({ "batchId": "b-1" }));
}

#[test]
fn clicks_during_settling_stay_queued_and_flush_in_order() {
    let queue = ClickQueue::default();
    assert_eq!(queue.enqueue_or_emit("b1".into()), ClickDelivery::Queued);
    let generation = queue.on_page_load_finished().expect("settling");
    // Arriving after `Finished` but before the settle delay must NOT emit early.
    assert_eq!(queue.enqueue_or_emit("b2".into()), ClickDelivery::Queued);
    assert_eq!(queue.finish_settling(generation), vec!["b1", "b2"]);
    assert_eq!(queue.enqueue_or_emit("b3".into()), ClickDelivery::EmitNow);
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
    assert_eq!(queue.finish_settling(second), vec!["b1", "b2", "b3"]);
}

#[test]
fn queue_is_bounded() {
    let queue = ClickQueue::default();
    for index in 0..(MAX_PENDING_CLICKS + 5) {
        queue.enqueue_or_emit(format!("b{index}"));
    }
    let generation = queue.on_page_load_finished().expect("settling");
    let drained = queue.finish_settling(generation);
    assert_eq!(drained.len(), MAX_PENDING_CLICKS);
    assert_eq!(drained.first().map(String::as_str), Some("b5"));
}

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
