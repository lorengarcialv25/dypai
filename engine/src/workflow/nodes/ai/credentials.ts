export const OpenAICredentials = {
  name: "openai",
  display_name: "OpenAI API",
  description: "Credenciales para acceder a los modelos de OpenAI (GPT-4o, o1, etc.).",
  logo_url: "https://static.dypai.es/icons/openai.svg",
  logo_url_dark: "https://static.dypai.es/icons/openai_dark.svg",
  schema_json: {
    properties: [
      {
        name: "apiKey",
        displayName: "API Key",
        type: "string",
        required: true,
        description: "Tu clave de API de OpenAI (sk-...)",
        placeholder: "sk-...",
      }
    ]
  }
};

export const AnthropicCredentials = {
  name: "anthropic",
  display_name: "Anthropic API",
  description: "Credenciales para acceder a los modelos de Claude (Anthropic).",
  // Mismas URLs que las opciones del nodo AI Agent (provider anthropic)
  logo_url: "https://static.dypai.es/icons/anthropic_black.svg",
  logo_url_dark: "https://static.dypai.es/icons/anthropic_white.svg",
  schema_json: {
    properties: [
      {
        name: "apiKey",
        displayName: "API Key",
        type: "string",
        required: true,
        description: "Tu clave de API de Anthropic (sk-ant-...)",
        placeholder: "sk-ant-...",
      }
    ]
  }
};

export const GeminiCredentials = {
  name: "gemini",
  display_name: "Google Gemini API",
  description: "Credenciales para acceder a los modelos de Google Gemini.",
  logo_url: "https://static.dypai.es/icons/gemini.svg",
  schema_json: {
    properties: [
      {
        name: "apiKey",
        displayName: "API Key",
        type: "string",
        required: true,
        description: "Tu clave de API de Google AI Studio.",
        placeholder: "AIza...",
      }
    ]
  }
};
