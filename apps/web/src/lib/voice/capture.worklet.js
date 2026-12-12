class VoiceCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.samples = new Float32Array(2048);
    this.offset = 0;
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel) return true;
    this.samples.set(channel, this.offset);
    this.offset += channel.length;
    if (this.offset === this.samples.length) {
      this.port.postMessage(this.samples, [this.samples.buffer]);
      this.samples = new Float32Array(2048);
      this.offset = 0;
    }
    return true;
  }
}

registerProcessor("ownbot-voice-capture", VoiceCapture);
