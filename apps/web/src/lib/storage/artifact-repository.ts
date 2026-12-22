import {
  deleteArtifactById,
  getArtifactById,
  listArtifactMetadata,
  saveArtifact,
  type ArtifactMetadata,
} from '@/lib/artifact-fs-adapter';
import { assertRegisteredStorageDriver } from './driver-registry';

export const FILESYSTEM_ARTIFACT_REPOSITORY_NAME = 'filesystem-repository';

export interface ArtifactRepository {
  readonly name: string;
  list(): ReturnType<typeof listArtifactMetadata>;
  get(id: string): ReturnType<typeof getArtifactById>;
  put(name: string, bytes: Buffer): ReturnType<typeof saveArtifact>;
  delete(id: string): ReturnType<typeof deleteArtifactById>;
}

const filesystemRepository: ArtifactRepository = {
  name: FILESYSTEM_ARTIFACT_REPOSITORY_NAME,
  list: listArtifactMetadata,
  get: getArtifactById,
  put: saveArtifact,
  delete: deleteArtifactById,
};

export function selectArtifactRepository(): ArtifactRepository {
  assertRegisteredStorageDriver('artifact-repository', filesystemRepository.name);
  return filesystemRepository;
}

export type { ArtifactMetadata };
