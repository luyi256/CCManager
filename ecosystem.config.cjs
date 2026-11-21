const fs = require('fs');
const path = require('path');

const localAgentConfig = path.join(__dirname, '.ccm-agent.json');
const hasLocalConfig = fs.existsSync(localAgentConfig);
const configArg = hasLocalConfig ? `--config=${localAgentConfig}` : undefined;
const runtimeDir = hasLocalConfig
  ? JSON.parse(fs.readFileSync(localAgentConfig, 'utf8')).runtimeDir
  : undefined;

module.exports = {
  apps: [
    {
      name: 'ccm-agent',
      ...(runtimeDir
        ? {
          cwd: __dirname,
          script: 'scripts/run-local-agent.sh',
          interpreter: 'bash',
          args: [runtimeDir, configArg],
        }
        : {
          cwd: './packages/agent',
          script: 'dist/index.js',
          args: configArg,
        }),
      out_file: '/tmp/ccm-agent.log',
      error_file: '/tmp/ccm-agent.log',
      merge_logs: true,
      env: {
        QWEN_CODE_SUPPRESS_YOLO_WARNING: '1'
      },
      autorestart: true,
      max_restarts: 10,
      restart_delay: 1000
    }
  ]
};
