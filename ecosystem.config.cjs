module.exports = {
  apps: [
    {
      name: "seed-agent",
      script: "npm",
      args: "run start -- --no-tui",
      cwd: "/home/Filthy/seed-agent",
      env: {
        NODE_ENV: "production",
        NO_TUI: "true",
      },
      max_memory_restart: "512M",
      restart_delay: 5000,
      max_restarts: 10,
      exp_backoff_restart_delay: 1000,
      log_date_format: "YYYY-MM-DD HH:mm:ss",
      error_file: "/home/Filthy/seed-agent/pm2-error.log",
      out_file: "/home/Filthy/seed-agent/pm2-out.log",
      merge_logs: true,
    },
  ],
};
