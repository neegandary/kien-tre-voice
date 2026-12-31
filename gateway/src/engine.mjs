export class ServiceError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export class Engine {
  constructor(config) { this.config = config; }

  async request(path, options = {}) {
    try {
      const response = await fetch(`${this.config.engineUrl}${path}`, {
        ...options,
        redirect: 'error',
        headers: { 'Authorization': `Bearer ${this.config.engineKey}`, ...options.headers },
        signal: AbortSignal.timeout(this.config.engineTimeoutMs),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new ServiceError(502, 'Voice engine rejected the request');
      }
      return response;
    } catch (error) {
      if (error instanceof ServiceError) throw error;
      throw new ServiceError(503, 'Voice engine unavailable or timed out');
    }
  }

  async json(path) {
    const response = await this.request(path);
    const bytes = await this.readBounded(response, 1024 * 1024);
    try { return JSON.parse(bytes.toString('utf8')); }
    catch { throw new ServiceError(502, 'Invalid response from voice engine'); }
  }

  async readBounded(response, limit) {
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) throw new ServiceError(502, 'Voice engine response exceeded size limit');
        chunks.push(Buffer.from(value));
      }
      return Buffer.concat(chunks);
    } finally { await reader.cancel().catch(() => {}); }
  }

  async synthesize(input) {
    const response = await this.request('/v1/audio/speech', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: input.text, voice: input.voice, response_format: input.format, stream: false }),
    });
    const bytes = await this.readBounded(response, this.config.maxAudioBytes);
    const valid = input.format === 'wav'
      ? bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WAVE'
      : bytes.subarray(0, 3).toString() === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0);
    if (!valid || bytes.length < 16) throw new ServiceError(502, 'Voice engine returned invalid audio');
    return bytes;
  }
}
