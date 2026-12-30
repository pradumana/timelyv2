/** In-memory recorder standing in for src/api/client during queue tests. */
type EndCall = { batchId: string; istDay: string; clientEndedAt?: string };
type StartCall = { batchId: string; istDay: string; clientStartedAt: string };

export const recorder = {
  endCalls: [] as EndCall[],
  startCalls: [] as StartCall[],
  failEndWith: null as unknown,
  failStartWith: null as unknown,
  reset() {
    this.endCalls = [];
    this.startCalls = [];
    this.failEndWith = null;
    this.failStartWith = null;
  },
};

export const api = {
  async endSession(batchId: string, istDay: string, clientEndedAt?: string): Promise<void> {
    recorder.endCalls.push({ batchId, istDay, clientEndedAt });
    if (recorder.failEndWith) throw recorder.failEndWith;
  },
  async startSession(batchId: string, istDay: string, clientStartedAt: string): Promise<void> {
    recorder.startCalls.push({ batchId, istDay, clientStartedAt });
    if (recorder.failStartWith) throw recorder.failStartWith;
  },
  async attendanceBatch(): Promise<{ results: [] }> { return { results: [] }; },
  async days(): Promise<[]> { return []; },
};
