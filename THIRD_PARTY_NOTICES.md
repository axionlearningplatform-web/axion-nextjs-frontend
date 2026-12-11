# Third-party models and notices

Model files that Axion downloads into the student's browser for the voice tutor (they are fetched
from Hugging Face at runtime and cached on the device; Axion does not redistribute them itself).

| Model | Used for | Author | Licence | Changes |
| --- | --- | --- | --- | --- |
| [Parakeet TDT 0.6B v2](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v2) (ONNX build: [ysdede/parakeet-tdt-0.6b-v2-onnx](https://huggingface.co/ysdede/parakeet-tdt-0.6b-v2-onnx)) | Cleaner transcript of each finished voice turn (screen only) | NVIDIA | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | Converted to ONNX by a third party; used unmodified otherwise |
| [Moonshine](https://huggingface.co/UsefulSensors) (v1 base: `onnx-community/moonshine-base-ONNX`; v2 streaming medium: `Masterx/moonshine-streaming-medium-ONNX`) | Live transcript while the student speaks | Useful Sensors / Moonshine AI | MIT | ONNX builds |
| [Smart Turn v3](https://huggingface.co/pipecat-ai/smart-turn-v3) | End-of-turn detection | Pipecat (Daily) | See the model card | None |

The Parakeet credit is also shown in the voice tutor itself, as CC BY 4.0 requires attribution where
the work is used.

## Cloud AI models (server side)

Curriculum tag suggestions and the TikZ diagram assistant call models hosted by DeepInfra from
Axion's backend (`meta-llama/Meta-Llama-3.1-8B-Instruct-Turbo` and `Qwen/Qwen3.5-9B`, and `deepseek-ai/DeepSeek-V4.1-Flash-1017` (DeepSeek, licence as listed on deepinfra.com) when "Complex image" is ticked). Nothing is
downloaded to teachers' or students' devices. Their use is governed by DeepInfra's terms and each
model's licence (Llama 3.1 Community License; Qwen3.5: Apache 2.0) as listed on deepinfra.com.
