import { runAxiCli, type AxiCliCommand } from "axi-sdk-js";
import { homeHeader, homeView } from "./commands/home.js";
import { defaultRuntime, type Runtime } from "./context.js";
import { fail } from "./errors.js";
import { COMMANDS, DESCRIPTION, topLevelHelp } from "./registry.js";
import { VERSION } from "./version.js";

export { DESCRIPTION };

export interface MainOptions {
  argv?: string[];
  stdout?: { write: (chunk: string) => unknown };
  runtime?: Runtime;
}

export async function main(options: MainOptions = {}): Promise<void> {
  const rt = options.runtime ?? defaultRuntime();
  const commands: Record<string, AxiCliCommand<undefined>> = {
    home: async (args) => ({ ...homeHeader(DESCRIPTION), ...(await homeView(args, rt)) }),
    // Che lệnh `update` có sẵn của SDK (`npm install -g mikrotik-axi@latest`): bản cài từ mã đã rà
    // soát không được tự thay bằng gói npm chưa ai đọc — gói đó sẽ cầm mật khẩu router.
    update: async () =>
      fail("self-update is disabled: this install was built from a reviewed git checkout", "UPDATE_DISABLED", [
        "`npm install -g mikrotik-axi@latest` would replace it with an unreviewed package",
        "To update: git pull in the checkout, review the changes, run `pnpm check`, then `npm run install:global`",
      ]),
  };
  for (const [name, spec] of Object.entries(COMMANDS)) {
    if (spec.run) commands[name] = (args) => spec.run!(args, rt);
  }
  await runAxiCli({
    description: DESCRIPTION,
    version: VERSION,
    ...(options.argv ? { argv: options.argv } : {}),
    ...(options.stdout ? { stdout: options.stdout } : {}),
    topLevelHelp: topLevelHelp(),
    getCommandHelp: (command) => COMMANDS[command]?.help,
    home: () => homeView([], rt),
    commands,
  });
}
