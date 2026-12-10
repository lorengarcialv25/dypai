import { defineCredentials } from "../types";

export const ElevenLabsCredentials = defineCredentials({
  name: "elevenlabs",
  display_name: "ElevenLabs API",
  description: "API key for ElevenLabs text-to-speech, speech-to-text, and voice cloning.",
  logo_url: "https://static.dypai.es/icons/elevenlabs.svg",
  schema_json: {
    properties: [
      {
        name: "apiKey",
        displayName: "API Key",
        type: "string",
        required: true,
        description: "Your ElevenLabs API key (xi-api-key).",
        placeholder: "sk_...",
      },
    ],
  },
});
