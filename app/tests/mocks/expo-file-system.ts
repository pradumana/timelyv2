/** Minimal double for expo-file-system/legacy used by photoQueue.ts imports. */
export const FileSystem = {
  documentDirectory: '/tmp/timely-test/',
  makeDirectoryAsync: async () => undefined,
  copyAsync: async () => undefined,
  deleteAsync: async () => undefined,
  getInfoAsync: async () => ({ exists: false }) as { exists: boolean },
};
export default FileSystem;
