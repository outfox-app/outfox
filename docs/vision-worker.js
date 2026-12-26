import {
  AutoProcessor,
  AutoModelForVision2Seq,
  RawImage,
} from "https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2";

const MODEL_ID = "HuggingFaceTB/SmolVLM-256M-Instruct";
let processor = null;
let model = null;

self.addEventListener("message", async (event) => {
  const { type } = event.data;

  if (type === "load") {
    try {
      const hasShaderF16 = Boolean(event.data.hasShaderF16);

      processor = await AutoProcessor.from_pretrained(MODEL_ID, {
        progress_callback: forwardProgress,
      });

      model = await AutoModelForVision2Seq.from_pretrained(MODEL_ID, {
        dtype: {
          embed_tokens: hasShaderF16 ? "fp16" : "fp32",
          vision_encoder: "q4",
          decoder_model_merged: "q4",
        },
        device: "webgpu",
        progress_callback: forwardProgress,
      });

      self.postMessage({ type: "ready" });
    } catch (err) {
      self.postMessage({ type: "error", message: err?.message || String(err) });
    }
    return;
  }

  if (type === "analyze") {
    try {
      if (!processor || !model) throw new Error("Vision model not loaded yet.");
      const image = await RawImage.fromBlob(event.data.imageBlob);

      const messages = [
        {
          role: "user",
          content: [
            { type: "image" },
            {
              type: "text",
              text: "Read the main brand name on this food package. Reply ONLY in this format: Brand: <brand name> | Category: <short food type>",
            },
          ],
        },
      ];

      const prompt = processor.apply_chat_template(messages, {
        add_generation_prompt: true,
      });

      const inputs = await processor(prompt, [image], {
        do_image_splitting: false,
      });

      const outputs = await model.generate({
        ...inputs,
        do_sample: false,
        max_new_tokens: 32,
      });

      const promptLen = inputs.input_ids.dims.at(-1);
      const generatedTokens = outputs.slice(null, [promptLen, null]);
      const decoded = processor.batch_decode(generatedTokens, {
        skip_special_tokens: true,
      });

      self.postMessage({ type: "result", text: (decoded[0] || "").trim() });
    } catch (err) {
      self.postMessage({ type: "error", message: err?.message || String(err) });
    }
  }
});

function forwardProgress(info) {
  if (info.status === "progress") {
    self.postMessage({
      type: "progress",
      file: info.file,
      progress: info.progress,
    });
  }
}
