//! Behavioral coverage helpers for mutation strategies.
//!
//! This module generates deterministic corpora by running each mutator against
//! real [`CaseSeed`] values.  It measures uniqueness and payload bounds instead
//! of inferring effectiveness from implementation details.

use std::collections::BTreeSet;

use crate::scheduler::{Mutator, MutatorRegistry};
use crate::CaseSeed;

pub const DEFAULT_CORPUS_SIZE: usize = 128;
pub const DEFAULT_MAX_PAYLOAD_LEN: usize = 4096;

/// A deterministic corpus produced by one mutation strategy.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StrategyCorpus {
    pub name: &'static str,
    pub inputs: Vec<CaseSeed>,
}

/// Coverage measurements for one strategy corpus.
#[derive(Debug, Clone, PartialEq)]
pub struct StrategyCoverage {
    pub name: &'static str,
    pub generated: usize,
    pub distinct_payloads: usize,
    pub max_payload_len: usize,
    pub bounded_fraction: f64,
    pub distinct_fraction: f64,
}

/// Aggregate effectiveness results for a set of mutation strategies.
#[derive(Debug, Clone, PartialEq)]
pub struct MutationEffectivenessReport {
    pub corpora: Vec<StrategyCorpus>,
    pub coverage: Vec<StrategyCoverage>,
    pub pairwise_distinct_pairs: usize,
    pub pairwise_comparable_pairs: usize,
}

impl MutationEffectivenessReport {
    /// Returns true when every configured threshold is satisfied.
    pub fn meets_thresholds(&self, thresholds: &EffectivenessThresholds) -> bool {
        if self.coverage.len() < thresholds.minimum_strategies {
            return false;
        }
        if self.coverage.iter().any(|coverage| {
            coverage.distinct_payloads < thresholds.minimum_distinct_payloads
                || coverage.bounded_fraction + f64::EPSILON
                    < thresholds.minimum_bounded_fraction
        }) {
            return false;
        }

        self.pairwise_comparable_pairs >= thresholds.minimum_distinct_strategy_pairs
            && self.pairwise_distinct_pairs >= thresholds.minimum_distinct_strategy_pairs
    }

    /// Convenience check that returns the failures instead of only a boolean.
    pub fn threshold_failures(&self, thresholds: &EffectivenessThresholds) -> Vec<String> {
        let mut failures = Vec::new();
        if self.coverage.len() < thresholds.minimum_strategies {
            failures.push(format!(
                "strategy count {} is below {}",
                self.coverage.len(),
                thresholds.minimum_strategies
            ));
        }
        for coverage in &self.coverage {
            if coverage.distinct_payloads < thresholds.minimum_distinct_payloads {
                failures.push(format!(
                    "{} produced {} distinct payloads, below {}",
                    coverage.name,
                    coverage.distinct_payloads,
                    thresholds.minimum_distinct_payloads
                ));
            }
            if coverage.bounded_fraction + f64::EPSILON < thresholds.minimum_bounded_fraction {
                failures.push(format!(
                    "{} bounded fraction {:.3} is below {:.3}",
                    coverage.name,
                    coverage.bounded_fraction,
                    thresholds.minimum_bounded_fraction
                ));
            }
        }
        if self.pairwise_distinct_pairs < thresholds.minimum_distinct_strategy_pairs {
            failures.push(format!(
                "distinct strategy pairs {} is below {}",
                self.pairwise_distinct_pairs,
                thresholds.minimum_distinct_strategy_pairs
            ));
        }
        failures
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct EffectivenessThresholds {
    pub minimum_strategies: usize,
    pub minimum_distinct_payloads: usize,
    pub minimum_bounded_fraction: f64,
    pub minimum_distinct_strategy_pairs: usize,
}

impl EffectivenessThresholds {
    pub fn new(
        minimum_strategies: usize,
        minimum_distinct_payloads: usize,
        minimum_bounded_fraction: f64,
        minimum_distinct_strategy_pairs: usize,
    ) -> Self {
        Self {
            minimum_strategies,
            minimum_distinct_payloads,
            minimum_bounded_fraction,
            minimum_distinct_strategy_pairs,
        }
    }
}

impl Default for EffectivenessThresholds {
    fn default() -> Self {
        Self {
            minimum_strategies: 6,
            minimum_distinct_payloads: 2,
            minimum_bounded_fraction: 1.0,
            minimum_distinct_strategy_pairs: 3,
        }
    }
}

/// Generate a deterministic corpus for one mutator.
pub fn generate_mutator_corpus(
    mutator: &dyn Mutator,
    seed: &CaseSeed,
    rng_seed: u64,
    iterations: usize,
    _max_payload_len: usize,
) -> StrategyCorpus {
    let mut rng = rng_seed;
    let mut inputs = Vec::with_capacity(iterations);
    for i in 0..iterations {
        let mut sample = seed.clone();
        sample.id = seed.id.wrapping_add(i as u64);
        let mutated = mutator.mutate(&sample, &mut rng);
        inputs.push(mutated);
    }
    StrategyCorpus {
        name: mutator.name(),
        inputs,
    }
}

/// Generate and measure corpora for every mutator in a registry.
pub fn generate_mutator_corpora(
    registry: &MutatorRegistry,
    seed: &CaseSeed,
    rng_seed: u64,
    iterations: usize,
    max_payload_len: usize,
) -> MutationEffectivenessReport {
    let mut corpora = Vec::with_capacity(registry.len());
    for (mutator, _) in registry.entries() {
        corpora.push(generate_mutator_corpus(
            mutator.as_ref(),
            seed,
            rng_seed,
            iterations,
            max_payload_len,
        ));
    }

    let coverage = corpora
        .iter()
        .map(|corpus| {
            let distinct_payloads: BTreeSet<_> =
                corpus.inputs.iter().map(|input| input.payload.as_slice()).collect();
            let distinct_payloads = distinct_payloads.len();
            let generated = corpus.inputs.len();
            let actual_max_payload_len = corpus
                .inputs
                .iter()
                .map(|input| input.payload.len())
                .max()
                .unwrap_or(0);
            let bounded = corpus
                .inputs
                .iter()
                .filter(|input| input.payload.len() <= max_payload_len)
                .count();

            StrategyCoverage {
                name: corpus.name,
                generated,
                distinct_payloads,
                max_payload_len: actual_max_payload_len,
                bounded_fraction: if generated == 0 {
                    0.0
                } else {
                    bounded as f64 / generated as f64
                },
                distinct_fraction: if generated == 0 {
                    0.0
                } else {
                    distinct_payloads as f64 / generated as f64
                },
            }
        })
        .collect();

    let mut pairwise_distinct_pairs = 0usize;
    let mut pairwise_comparable_pairs = 0usize;
    for left_index in 0..corpora.len() {
        let left: BTreeSet<Vec<u8>> = corpora[left_index]
            .inputs
            .iter()
            .map(|input| input.payload.clone())
            .collect();
        for right_index in left_index + 1..corpora.len() {
            let right: BTreeSet<Vec<u8>> = corpora[right_index]
                .inputs
                .iter()
                .map(|input| input.payload.clone())
                .collect();
            pairwise_comparable_pairs += 1;
            if !left.is_disjoint(&right) {
                continue;
            }
            pairwise_distinct_pairs += 1;
        }
    }

    MutationEffectivenessReport {
        corpora,
        coverage,
        pairwise_distinct_pairs,
        pairwise_comparable_pairs,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_strategies_produce_distinct_bounded_corpora() {
        let registry = MutatorRegistry::default_registry();
        let seed = CaseSeed {
            id: 42,
            payload: vec![0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88],
        };
        let report = generate_mutator_corpora(
            &registry,
            &seed,
            0x1234_5678_9abc_def0,
            DEFAULT_CORPUS_SIZE,
            DEFAULT_MAX_PAYLOAD_LEN,
        );

        assert_eq!(report.coverage.len(), 6);
        assert!(
            report.meets_thresholds(&EffectivenessThresholds::default()),
            "{:?}",
            report.threshold_failures(&EffectivenessThresholds::default())
        );

        for coverage in &report.coverage {
            assert_eq!(coverage.generated, DEFAULT_CORPUS_SIZE);
            assert!(coverage.distinct_payloads >= 2, "{}", coverage.name);
            assert_eq!(coverage.bounded_fraction, 1.0, "{}", coverage.name);
        }
    }

    #[test]
    fn corpus_generation_is_deterministic() {
        let registry = MutatorRegistry::default_registry();
        let seed = CaseSeed {
            id: 7,
            payload: vec![1, 2, 3, 4],
        };
        let mut first = generate_mutator_corpora(&registry, &seed, 99, 32, 4096);
        let mut second =
            generate_mutator_corpora(&MutatorRegistry::default_registry(), &seed, 99, 32, 4096);
        assert_eq!(first.corpora, second.corpora);
        first.corpora[0].inputs[0].payload[0] ^= 1;
        assert_ne!(first.corpora, second.corpora);
    }

    #[test]
    fn corpus_generation_respects_small_payload_limit() {
        let registry = MutatorRegistry::default_registry();
        let seed = CaseSeed {
            id: 1,
            payload: vec![0u8; 64],
        };
        let report = generate_mutator_corpora(&registry, &seed, 1, 16, 64);
        assert!(report.coverage.iter().all(|coverage| {
            coverage.max_payload_len <= 64
        }));
    }
}
