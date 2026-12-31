//! Deterministic faithful-polish targets and digit-relation classification for the opt-in
//! accuracy harness (#36 / #17 context). Test-only: the kernel polish guard and prompt remain the
//! authority; classifications here are explicit harness bookkeeping that must match declared
//! expectations (mismatches fail loudly and are never downgraded).

mod contract;
mod digit_relation;
mod ideal_builder;
#[cfg(test)]
mod tests;

pub(super) use contract::{
    check_numeric_representation, contract_probes_from_clip, model_free_contract_probes,
    run_and_assert_contract_probes, NumericRepresentationCheck, ProbeOutcome,
    NUMERIC_METRICS_SCOPE_NOTE, POLISH_CONTRACT_SCORE_BASIS,
};
