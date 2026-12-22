//! Sample regression test harness for crashlab-core.
//!
//! This harness demonstrates how to use generated regression test snippets
//! from `crashlab-core::scenario_export::write_rust_regression_snippet`.
//!
//! Generated snippets can be placed in the `tests/` directory and will be
//! automatically discovered and run by `cargo test`.

#[cfg(test)]
mod tests {
    use crashlab_core::taxonomy::{classify_failure, FailureClass};
    use crashlab_core::{replay_seed_bundle, CaseBundle, CaseSeed, CrashSignature};

    /// Example manually-written regression test following the same pattern
    /// that generated snippets use.
    ///
    /// This test demonstrates:
    /// - How to construct a CaseBundle from known seed and signature values
    /// - How to use replay_seed_bundle to verify the failure reproduces
    /// - The assertion pattern that confirms signature matching
    #[test]
    fn example_manual_regression_test() {
        let bundle = CaseBundle {
            seed: CaseSeed {
                id: 1,
                payload: vec![0x13, 0x4c, 0xdb],
            },
            signature: CrashSignature {
                category: "xdr".to_string(),
                digest: 642423753474530485,
                signature_hash: 14408820248937076130,
            },
            environment: None,
            failure_payload: vec![],
            rpc_envelope: None,
            engine_version: crashlab_core::engine_version::ENGINE_VERSION.to_string(),
        };

        let result = replay_seed_bundle(&bundle);
        assert_eq!(result.actual.category, "xdr");
        assert_eq!(result.actual.digest, 642423753474530485);
        assert_eq!(result.actual.signature_hash, 14408820248937076130);
        assert!(
            result.matches,
            "replay should match exported failing bundle signature"
        );
    }

    /// Guard: harness category labels stay aligned with taxonomy `FailureClass` strings.
    /// If taxonomy labels change, regenerate harness expectations (and this snapshot).
    #[test]
    fn taxonomy_label_snapshot_matches_harness_categories() {
        let expected = [
            (FailureClass::Auth, "auth"),
            (FailureClass::Budget, "budget"),
            (FailureClass::State, "state"),
            (FailureClass::Xdr, "xdr"),
            (FailureClass::InvalidEnumTag, "invalid-enum-tag"),
            (FailureClass::EmptyInput, "empty-input"),
            (FailureClass::OversizedInput, "oversized-input"),
            (FailureClass::Unknown, "unknown"),
            (FailureClass::Timeout, "timeout"),
            (FailureClass::InternalPanic, "internal-panic"),
        ];
        for (class, label) in expected {
            assert_eq!(class.as_str(), label);
        }
        // Payloads used by harness fixtures must classify to the labels we assert.
        assert_eq!(
            classify_failure(&CaseSeed {
                id: 1,
                payload: vec![0x13, 0x4c, 0xdb]
            }),
            FailureClass::Xdr
        );
        assert_eq!(
            classify_failure(&CaseSeed {
                id: 42,
                payload: vec![0xb6, 0xa0, 0xdf]
            }),
            FailureClass::Auth
        );
        assert_eq!(
            classify_failure(&CaseSeed {
                id: 99,
                payload: vec![]
            }),
            FailureClass::EmptyInput
        );
    }

    // ---------------------------------------------------------------------
    // Mixed-outcome bulk replay harness (#2587)
    // ---------------------------------------------------------------------

    use crashlab_core::classify;
    use std::collections::BTreeMap;

    #[derive(Debug, Clone, PartialEq, Eq)]
    enum ItemOutcome {
        Passed,
        Failed(String),
        Skipped,
    }

    #[derive(Debug, Default)]
    struct BulkSummary {
        outcomes: BTreeMap<u64, ItemOutcome>,
        cancelled: bool,
    }

    impl BulkSummary {
        fn count(&self, f: impl Fn(&ItemOutcome) -> bool) -> usize {
            self.outcomes.values().filter(|o| f(o)).count()
        }
        fn passed(&self) -> usize {
            self.count(|o| *o == ItemOutcome::Passed)
        }
        fn failed_ids(&self) -> Vec<u64> {
            self.outcomes
                .iter()
                .filter(|(_, o)| matches!(o, ItemOutcome::Failed(_)))
                .map(|(id, _)| *id)
                .collect()
        }
    }

    fn bundle_for(id: u64, payload: Vec<u8>) -> CaseBundle {
        let seed = CaseSeed { id, payload };
        CaseBundle {
            signature: classify(&seed),
            seed,
            environment: None,
            failure_payload: vec![],
            rpc_envelope: None,
            engine_version: crashlab_core::engine_version::ENGINE_VERSION.to_string(),
        }
    }

    /// Corrupts the recorded signature so replay reports a mismatch for this item.
    fn poisoned(mut b: CaseBundle) -> CaseBundle {
        b.signature.signature_hash ^= 0xdead_beef;
        b
    }

    /// Runs `ids` through replay in order. `cancel_after` stops the queue once
    /// that many items have been attempted; the rest are recorded as Skipped.
    fn run_bulk(
        bundles: &BTreeMap<u64, CaseBundle>,
        ids: &[u64],
        cancel_after: Option<usize>,
        prior: Option<BulkSummary>,
    ) -> (BulkSummary, usize) {
        let mut summary = prior.unwrap_or_default();
        let mut executed = 0;
        for (n, id) in ids.iter().enumerate() {
            if cancel_after.is_some_and(|limit| n >= limit) {
                summary.cancelled = true;
                summary.outcomes.entry(*id).or_insert(ItemOutcome::Skipped);
                continue;
            }
            let outcome = match bundles.get(id) {
                None => ItemOutcome::Failed("missing bundle".into()),
                Some(b) => {
                    executed += 1;
                    if replay_seed_bundle(b).matches {
                        ItemOutcome::Passed
                    } else {
                        ItemOutcome::Failed("signature mismatch".into())
                    }
                }
            };
            summary.outcomes.insert(*id, outcome);
        }
        (summary, executed)
    }

    fn fixture() -> BTreeMap<u64, CaseBundle> {
        let mut m = BTreeMap::new();
        m.insert(1, bundle_for(1, vec![0x13, 0x4c, 0xdb]));
        m.insert(2, poisoned(bundle_for(2, vec![0xb6, 0xa0, 0xdf])));
        m.insert(3, bundle_for(3, vec![]));
        m.insert(4, poisoned(bundle_for(4, vec![0x13, 0x4c, 0xdb])));
        m.insert(5, bundle_for(5, vec![0xb6, 0xa0, 0xdf]));
        m
    }

    #[test]
    fn bulk_partial_failures_are_listed_with_accurate_counts() {
        let bundles = fixture();
        let (s, executed) = run_bulk(&bundles, &[1, 2, 3, 4, 5, 99], None, None);
        assert_eq!(executed, 5);
        assert_eq!(s.passed(), 3);
        assert_eq!(s.failed_ids(), vec![2, 4, 99]);
        assert_eq!(
            s.outcomes[&99],
            ItemOutcome::Failed("missing bundle".into())
        );
        assert_eq!(s.outcomes.len(), 6, "every requested item has exactly one outcome");
        assert!(!s.cancelled);
    }

    #[test]
    fn bulk_cancellation_stops_the_queue() {
        let bundles = fixture();
        let (s, executed) = run_bulk(&bundles, &[1, 2, 3, 4, 5], Some(2), None);
        assert!(s.cancelled);
        assert_eq!(executed, 2, "no work is performed after cancellation");
        assert_eq!(s.outcomes[&1], ItemOutcome::Passed);
        assert!(matches!(s.outcomes[&2], ItemOutcome::Failed(_)));
        for id in [3, 4, 5] {
            assert_eq!(s.outcomes[&id], ItemOutcome::Skipped);
        }
    }

    #[test]
    fn bulk_retry_of_failed_only_is_safe_and_converges() {
        let mut bundles = fixture();
        let ids = [1, 2, 3, 4, 5];
        let (first, _) = run_bulk(&bundles, &ids, None, None);
        let failed = first.failed_ids();
        assert_eq!(failed, vec![2, 4]);

        // Fix the root cause for the failed items, then retry only those.
        bundles.insert(2, bundle_for(2, vec![0xb6, 0xa0, 0xdf]));
        bundles.insert(4, bundle_for(4, vec![0x13, 0x4c, 0xdb]));
        let (second, executed) = run_bulk(&bundles, &failed, None, Some(first));

        assert_eq!(executed, 2, "retry re-executes only the failed items");
        assert_eq!(second.passed(), 5);
        assert!(second.failed_ids().is_empty());
    }

    #[test]
    fn bulk_retry_after_cancellation_runs_only_the_skipped_items() {
        let bundles = fixture();
        let ids = [1, 3, 5, 2, 4];
        let (cancelled, first_exec) = run_bulk(&bundles, &ids, Some(3), None);
        assert_eq!(first_exec, 3);
        let skipped: Vec<u64> = cancelled
            .outcomes
            .iter()
            .filter(|(_, o)| **o == ItemOutcome::Skipped)
            .map(|(id, _)| *id)
            .collect();
        assert_eq!(skipped, vec![2, 4]);
        let (resumed, exec) = run_bulk(&bundles, &skipped, None, Some(cancelled));
        assert_eq!(exec, 2);
        assert_eq!(resumed.outcomes.len(), 5);
        assert_eq!(resumed.passed(), 3);
        assert_eq!(resumed.failed_ids(), vec![2, 4]);
    }

    #[test]
    fn bulk_rerun_is_deterministic() {
        let bundles = fixture();
        let ids = [5, 4, 3, 2, 1];
        let (a, _) = run_bulk(&bundles, &ids, None, None);
        let (b, _) = run_bulk(&bundles, &ids, None, None);
        assert_eq!(a.outcomes, b.outcomes);
    }
}
