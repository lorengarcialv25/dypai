export const TelegramCredentials = {
  name: "telegram",
  display_name: "Telegram Bot API",
  description: "Credenciales para interactuar con la API de bots de Telegram.",
  logo_url: "https://static.dypai.es/icons/telegram.svg",
  schema_json: {
    properties: [
      {
        name: "botToken",
        displayName: "Bot Token",
        type: "string",
        required: true,
        description: "El token de tu bot proporcionado por @BotFather",
        placeholder: "123456789:ABCdefGHIjklMNOpqrsTUVwxyz",
      }
    ]
  }
};
