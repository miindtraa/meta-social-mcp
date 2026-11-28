"""Transcribe an audio/video file with faster-whisper and print JSON.

Usage: python3 transcribe.py <file> [model] [model_dir]
Models download once into model_dir (default: ./models). 'small' handles Hindi and English well.
"""
import json
import subprocess
import sys

import numpy as np
from faster_whisper import WhisperModel

path = sys.argv[1]
model_name = sys.argv[2] if len(sys.argv) > 2 else "small"
model_dir = sys.argv[3] if len(sys.argv) > 3 else "models"

model = WhisperModel(model_name, device="cpu", compute_type="int8", download_root=model_dir)
# Decode with ffmpeg (works for any video or audio) to 16 kHz mono samples.
pcm = subprocess.run(
    ["ffmpeg", "-v", "error", "-i", path, "-vn", "-ac", "1", "-ar", "16000", "-f", "s16le", "-"],
    check=True, capture_output=True,
).stdout
audio = np.frombuffer(pcm, np.int16).astype(np.float32) / 32768.0
if audio.size < 1600:
    print(json.dumps({"language": None, "duration": 0, "segments": [], "note": "no audio track"}))
    sys.exit(0)
segments, info = model.transcribe(audio, vad_filter=True, beam_size=1, condition_on_previous_text=False)
out = {
    "language": info.language,
    "language_probability": round(info.language_probability, 2),
    "duration": round(info.duration, 2),
    "segments": [{"start": round(s.start, 2), "end": round(s.end, 2), "text": s.text.strip()} for s in segments],
}
print(json.dumps(out, ensure_ascii=False))
