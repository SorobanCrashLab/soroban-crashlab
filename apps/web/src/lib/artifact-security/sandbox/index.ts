/**
 * Artifact Security - Sandbox Module
 *
 * gVisor/Kata container sandbox for reproduction execution.
 *
 * Re-exports are explicit where two modules define similarly named helper
 * types; the canonical definitions live in SandboxProfile and SandboxManager.
 */

export * from './SandboxProfile.js';
export * from './SandboxManager.js';
export { GVisorIntegration, createGVisorIntegration } from './gVisorIntegration.js';
export type {
  RunscConfig,
  SandboxConfig,
  FilesConfig,
  ContainerSpec,
  RunscVersion,
  RunOptions,
  RunResult,
} from './gVisorIntegration.js';
