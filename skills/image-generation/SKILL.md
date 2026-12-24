---
name: image-generation
description: Generate and edit images with the session’s selected image service.
---

Use `image_generation` for explicit image requests. Follow the latest selected service contract and prompting guidance. Never ask for keys or expose service details.

- For edits pass `operation="edit"` and reference attachment IDs in `inputs`. The host can infer a single attached or quoted image this turn. Clarify missing or ambiguous references. Keep each reference as an uploaded input, explain its role and specify what changes or stays. Preserve exact lettering.
- Use service defaults unless the user specifies `model`, resolution (`width`, `height`), count (`n`) or `output_format`. Never substitute a different model. Use a supported batch for multiple images. Let the host reject unsupported options.
- Follow the shared media concurrency limits. For each failed request allow at most three retries after the initial attempt (four attempts total). Stop on invalid input, revoked access, unsupported options or uncertain billing. Never vary parameters to evade this limit.
- Let the host register and deliver images. Omit image Markdown, paths and IDs.
