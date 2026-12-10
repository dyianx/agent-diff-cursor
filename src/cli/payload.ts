// The code the patcher adds to Cursor's workbench file: only a small loader.
//
// The diff code itself needs to run inside Cursor's window, where Cursor's inline diff service
// lives, but it ships in the extension (src/renderer, built to dist/agent-diff-renderer.js), so
// it can change without patching Cursor again. The loader registers "_agentDiff.load", which the
// extension calls with that file's vscode-file:// URL. The loader imports it and hands it the
// two minified names it can't find on its own, filled in by the patcher:
//   __CREATE_DECORATOR__  the function that turns a service ID into a lookup key
//   __COMMANDS_REGISTRY__ the global list of commands
// plus Cursor's instantiation service, taken before the first await (a command's accessor
// stops working after it), so the diff code can get any service at any time.
// `state` lives as long as the window, so the diff code can be loaded again without losing it.
//
// The workbench file is an ES module, so import() works here. Cursor's page only allows scripts
// from its app and extensions folders, and only files with this one name are loaded.
export const PAYLOAD_TEMPLATE = String.raw`;(() => { try {
  const createDecorator = __CREATE_DECORATOR__, commandsRegistry = __COMMANDS_REGISTRY__;
  const state = (globalThis.__agentDiff ??= {});
  commandsRegistry.registerCommand("_agentDiff.load", async (accessor, url) => {
    if (typeof url !== "string" || !/^vscode-file:\/\/vscode-app\/[^?#]*\/agent-diff-renderer\.js(\?[^#]*)?$/.test(url)) throw new Error("agent-diff: refused URL");
    const instantiationService = accessor.get(createDecorator("instantiationService"));
    const code = await import(url);
    code.activate({ createDecorator, commandsRegistry, instantiationService, state });
  });
  commandsRegistry.registerCommand("_agentDiff.version", () => __PATCH_VERSION__);
} catch (error) { console.error("[agent-diff] loader did not load:", error); } })();`;
