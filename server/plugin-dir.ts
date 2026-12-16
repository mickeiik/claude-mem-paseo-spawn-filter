import { join } from "node:path";
import { connectHostDaemon } from "./host-daemon";
import { PLUGIN_ID, errorText, log, normalizeId } from "./shared";

// Generic Paseo plugin directory resolution (for wrapper.sh and provider
// integration files shipped next to it).
export function createPluginDirectory() {
  let pluginDir: string | null = null;
  let pluginDirInFlight: Promise<string | null> | null = null;
  let onResolved: ((dir: string) => void) | null = null;

  function resolvePluginDir(): Promise<string | null> {
    if (pluginDir) return Promise.resolve(pluginDir);
    if (pluginDirInFlight) return pluginDirInFlight;
    pluginDirInFlight = (async () => {
      const daemon = await connectHostDaemon();
      if (!daemon) {
        log("plugin.dir.unavailable", { reason: "host daemon client unavailable" });
        return null;
      }
      try {
        if (typeof daemon.listPlugins !== "function") {
          log("plugin.dir.unavailable", { reason: "listPlugins not exposed" });
          return null;
        }
        const plugins = await daemon.listPlugins();
        const self = Array.isArray(plugins) ? plugins.find((item) => item?.id === PLUGIN_ID) : null;
        const found = normalizeId(self?.path);
        if (!found) {
          log("plugin.dir.missing", {
            ids: Array.isArray(plugins) ? plugins.map((item) => item?.id ?? null) : [],
          });
          return null;
        }
        pluginDir = found;
        log("plugin.dir.resolved", { path: pluginDir, wrapper: join(pluginDir, "wrapper.sh") });
        onResolved?.(found);
        return pluginDir;
      } catch (error) {
        log("plugin.dir.failed", { error: errorText(error) });
        return null;
      } finally {
        await daemon.close?.().catch(() => {});
      }
    })().finally(() => {
      pluginDirInFlight = null;
    });
    return pluginDirInFlight;
  }

  // Start resolving the plugin directory at load so open.before rarely waits.
  function start() {
    void resolvePluginDir().catch(() => {});
  }

  function getPluginDir(): string | null {
    return pluginDir;
  }

  function setPluginDir(dir: string | null) {
    pluginDir = dir;
  }

  function clearPluginDir() {
    pluginDir = null;
  }

  function setOnResolved(callback: (dir: string) => void) {
    onResolved = callback;
  }

  return { start, resolvePluginDir, getPluginDir, setPluginDir, clearPluginDir, setOnResolved };
}

export type PluginDirectory = ReturnType<typeof createPluginDirectory>;
