use crashlab_core::{
    generate_mutator_corpora, CaseSeed, EffectivenessThresholds, MutatorRegistry,
    DEFAULT_CORPUS_SIZE, DEFAULT_MAX_PAYLOAD_LEN,
};

#[test]
fn each_default_mutation_strategy_has_effective_distinct_bounded_corpus() {
    let registry = MutatorRegistry::default_registry();
    let seed = CaseSeed {
        id: 0x4a_4e_4b,
        payload: vec![0x10, 0x20, 0x30, 0x40, 0x50, 0x60],
    };

    let report = generate_mutator_corpora(
        &registry,
        &seed,
        0xd15c_0ffe_e5c0_ffee,
        DEFAULT_CORPUS_SIZE,
        DEFAULT_MAX_PAYLOAD_LEN,
    );

    let failures = report.threshold_failures(&EffectivenessThresholds::default());
    assert!(
        failures.is_empty(),
        "mutation strategy effectiveness failed: {failures:?}"
    );

    assert!(report.coverage.iter().all(|c| c.generated == DEFAULT_CORPUS_SIZE));
    assert!(report.coverage.iter().all(|c| c.distinct_payloads >= 2));
    assert!(report.coverage.iter().all(|c| c.bounded_fraction == 1.0));
    assert!(report.pairwise_distinct_pairs >= 3);
}
