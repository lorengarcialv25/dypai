# TODO: Mejoras del Engine de IA

## Memoria Persistente
Actualmente la memoria del agente está desactivada y era efímera (en RAM). La idea es implementar un sistema de memoria persistente aprovechando que DYPAI tiene una base de datos por aplicación.

### Tareas:
1. **Crear tabla de memoria**: Implementar un script que cree automáticamente la tabla `_dypai_ai_memory` en la base de datos de la aplicación del usuario si no existe.
   - Campos sugeridos: `id`, `session_id`, `role`, `content`, `tool_calls`, `created_at`.
2. **Refactorizar `memory.ts`**: Crear una interfaz `MemoryBackend` y mover la lógica actual de RAM a una implementación `InMemoryBackend`.
3. **Implementar `PostgresMemoryBackend`**: Crear una implementación que use `ctx.sql` para leer y escribir el historial directamente en la DB de la app.
4. **Habilitar en el Agente**: Volver a activar los parámetros de memoria en `agent.ts` y conectar el nuevo backend.

## Frontend: Widget agent_tool_select
El nodo agent usa `typeOptions.widget: "agent_tool_select"` para el parámetro `tool_ids`.
El frontend debe cargar los endpoints con `is_tool = true` del proyecto y mostrarlos como opciones seleccionables con nombre + descripción + input schema.
