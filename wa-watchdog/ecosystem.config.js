module.exports = {
  apps: [
    {
      name: 'wa-watchdog',
      script: 'src/index.js',
      cwd: __dirname,
      autorestart: true,
      max_restarts: 100,
      restart_delay: 10000,
      max_memory_restart: '250M',
      env: { NODE_ENV: 'production' }
    }
  ]
};
