/**
 * Artifact Security - Supply Chain Module
 * 
 * SLSA attestation, SBOM generation, vulnerability scanning, provenance.
 */

export {
  SLSAAttestationService,
  createSLSAAttestationService,
} from './SLSAAttestation.js';
export type { SLSAArtifact as SLSABuildArtifact } from './SLSAAttestation.js';
export * from './SBOMGenerator.js';
export * from './VulnerabilityScanner.js';
export * from './ProvenanceBuilder.js';