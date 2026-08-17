/**
 * CLI Execution Example (Tool Fabric 1.0)
 *
 * Demonstrates REAL command-line tool execution:
 *
 *   1. Discover CLI tools on the system PATH (curated allow-list)
 *   2. Connect a specific CLI tool through the Connector
 *   3. Call it — the command runs in a child process with args mapped
 *      from the unified args spec
 *   4. Output is captured; JSON stdout is parsed into `data`
 */

import { connect, discoverCLITools } from '../src/index.js';
import { spawn } from 'node:child_process';

/**
 * Detect whether this environment allows spawning with piped stdio
 * (some sandboxes deny it with EPERM; the example degrades gracefully).
 */
function canSpawnWithPipes() {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(process.execPath, ['-e', 'process.exit(0)'], {
        stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch {
      resolve(false);
      return;
    }
    child.on('error', () => resolve(false));
    child.on('close', code => resolve(code === 0));
    setTimeout(() => resolve(false), 3000).unref?.();
  });
}

async function main() {
  console.log('🚀 Tool Fabric 1.0 - CLI Execution Example\n');

  if (!(await canSpawnWithPipes())) {
    console.log('⚠ This environment blocks child-process pipes (EPERM).');
    console.log('  Real CLI execution needs to spawn child processes — run outside the sandbox.');
    console.log('  (CLI execution is covered by unit tests with injectable spawn.)');
    return;
  }

  // ============================================================
  // 1. Discover CLI tools on PATH
  // ============================================================
  const discovered = await discoverCLITools();
  console.log(`1. Discovered ${discovered.length} known CLI tools on PATH`);
  console.log(`   ${discovered.map(t => t.name).join(', ')}\n`);

  // ============================================================
  // 2. Register the tools with the Connector (as cli source)
  // ============================================================
  const connector = await connect('cli', { tools: discovered });
  console.log(`2. Connected. Tool count: ${connector.getToolCount()}\n`);

  // ============================================================
  // 3. Call a tool — real child-process execution
  // ============================================================
  // `cli_node` runs `node --version`
  if (connector.getTool('cli_node')) {
    const result = await connector.call('cli_node', {});
    console.log('3. Real CLI call: cli_node (node --version)');
    console.log(`   → exitCode: ${result.exitCode}`);
    console.log(`   → stdout: ${result.stdout.trim()}`);
    console.log(`   → success: ${result.success}\n`);
  }

  // ============================================================
  // 4. A custom CLI tool with a mapped argument spec
  // ============================================================
  const custom = await connect('cli', {
    tools: [
      {
        name: 'say_hello',
        description: 'Greet someone with node',
        command: process.execPath,
        args: 'name:str, excited?:bool'
      }
    ]
  });

  const greeting = await custom.call('say_hello', {
    name: 'Tool Fabric',
    excited: true
  });
  console.log('4. Custom CLI tool: say_hello(name="Tool Fabric", excited=true)');
  console.log(`   → exitCode: ${greeting.exitCode}`);
  console.log(`   → stdout: ${greeting.stdout.trim()}`);
  console.log(`   → success: ${greeting.success}`);

  // ============================================================
  // 5. Batch CLI calls (concurrent execution)
  // ============================================================
  const batch = await custom.callMany([
    { tool: 'say_hello', args: { name: 'alpha' } },
    { tool: 'say_hello', args: { name: 'beta', excited: true } }
  ]);
  console.log('\n5. Batch calls (callMany):');
  for (const item of batch) {
    console.log(`   ${item.success ? '✔' : '✖'} ${item.tool}: ${item.result?.stdout.trim()}`);
  }

  connector.disconnect();
  custom.disconnect();
  console.log('\n✅ CLI execution example completed!');
}

main().catch(error => {
  console.error('Example failed:', error.message);
  process.exitCode = 1;
});
