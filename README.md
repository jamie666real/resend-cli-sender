# EggPanel

EggPanel is a small Linux-hosted web panel for importing Pterodactyl-style egg
JSON and managing game-server Docker containers. It is an application you install
on an existing Linux machine, not a bootable operating system.

## What it does

- Imports an egg JSON file with a name, Docker image, startup command, and
  optional environment variables.
- Creates Docker containers with CPU and memory limits, a dedicated data
  directory, and one published TCP or UDP port.
- Starts, stops, deletes, and shows the last 200 lines of container logs.
- Requires an administrator password and prints local network URLs at startup.
- Binds to `0.0.0.0` and uses Railway's `PORT` and `RAILWAY_PUBLIC_DOMAIN`
  environment variables when deployed there.

Egg install scripts are intentionally not run. The egg startup command does run
inside its container, so only import eggs and images you trust.

## Install on Linux

Install Node.js 22 or newer, Docker Engine, and systemd first. Clone this
repository and run:

```sh
git clone https://github.com/jamie666real/resend-cli-sender.git eggpanel
cd eggpanel
sudo ./install.sh
```

The installer builds the panel, creates a strong admin password, and enables a
systemd service. Save the generated password shown in the installer output. The
panel is available at `http://<machine-ip>:3000`; allow TCP port 3000 through
your firewall. Its startup logs also list detected local network addresses.

To update, pull the latest code in the clone and run `sudo ./install.sh` again.
The installer preserves `/etc/eggpanel.env` and all panel data in
`/var/lib/eggpanel`.

## Run manually

```sh
npm ci
npm run build
PANEL_PASSWORD='use-a-password-at-least-12-characters' npm start
```

The panel listens on `0.0.0.0:3000` by default. Set `PORT` or `PANEL_DATA_DIR`
to change the port or data directory.

## Railway

Configure Railway's build command as `npm ci --include=dev && npm run build`
and its start command as `npm start`, then expose the service over HTTP.
EggPanel binds to `0.0.0.0` and honors Railway's assigned `PORT`; Railway's
generated domain can then open the panel in a browser. Set `PANEL_PASSWORD` to
a unique password of at least 12 characters in Railway's service variables
before deploying.

Railway's usual application container does not include a Docker Engine for
hosting game containers, so Docker-backed create/start/stop/log actions require
a reachable Docker Engine. For actual game-server hosting, install EggPanel on
a VPS or local Linux machine with Docker Engine. Use a persistent Railway
volume if you want panel egg and server metadata to survive redeployments.

## Import an egg and create a server

1. Sign in with the administrator password.
2. Select a Pterodactyl-style egg `.json` file in **Import an egg JSON**.
3. Choose that egg under **Create a server**, set its host port, protocol,
   memory, CPU limit, and any required egg variables, then create it.
4. Open the machine's network address and allocated port in your game client.

The first Docker image listed by the egg is used. Place required game files in
the server's host data directory under `/var/lib/eggpanel/servers/<id>` (or the
configured `PANEL_DATA_DIR`) before starting an egg that expects those files.
Deleting a server removes its container but retains its data directory.

## Security notes

EggPanel's Docker management needs permission to control the host Docker
daemon. On the included systemd installation it runs as root; access to this
panel is therefore highly privileged. Keep it behind a trusted network or
HTTPS reverse proxy, use a unique strong password, and do not expose it
without understanding that trust boundary. Containers receive memory/CPU/PID
limits, dropped Linux capabilities, and no-new-privileges, but this is not a
replacement for a dedicated game-server host or a multi-user permission system.

The MVP has one administrator account, one port per server, no SFTP/file
manager, and no Pterodactyl installation-script execution.
