export class ConsensusError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ConsensusError';
    this.code = code;
  }
}
