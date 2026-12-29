#!/usr/bin/env bash
# Hardens a fresh Debian 12 server and installs Docker Engine.
# Run as root over SSH:  ssh root@SERVER 'bash -s' < vultr/setup-debian-docker.sh
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive
DEPLOY_USER="deploy"
ADMIN_KEY="${ADMIN_SSH_PUBKEY:-}"   # optional extra key for the deploy user

echo "==> [1/7] System update"
apt-get update -y
apt-get upgrade -y
apt-get install -y --no-install-recommends ca-certificates curl gnupg ufw fail2ban unattended-upgrades openssh-server sudo

echo "==> [2/7] Install Docker Engine (official Debian repo)"
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/debian/gpg | gpg --dearmor --yes -o /etc/apt/keyrings/docker.gpg
chmod a+r /etc/apt/keyrings/docker.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/debian $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
  > /etc/apt/sources.list.d/docker.list
apt-get update -y
apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
systemctl enable --now docker
docker --version

echo "==> [3/7] Create non-root admin user '$DEPLOY_USER'"
if ! id "$DEPLOY_USER" >/dev/null 2>&1; then
  useradd -m -s /bin/bash "$DEPLOY_USER"
fi
usermod -aG sudo,docker "$DEPLOY_USER"
install -d -m 700 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "/home/$DEPLOY_USER/.ssh"
# Copy root's authorized keys (the Vultr SSH key) to the deploy user.
if [ -s /root/.ssh/authorized_keys ]; then
  cat /root/.ssh/authorized_keys > "/home/$DEPLOY_USER/.ssh/authorized_keys"
fi
if [ -n "$ADMIN_KEY" ]; then
  echo "$ADMIN_KEY" >> "/home/$DEPLOY_USER/.ssh/authorized_keys"
fi
chown "$DEPLOY_USER:$DEPLOY_USER" "/home/$DEPLOY_USER/.ssh/authorized_keys"
chmod 600 "/home/$DEPLOY_USER/.ssh/authorized_keys"
# Passwordless sudo for the deploy user (key-only login is enforced below).
echo "$DEPLOY_USER ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/90-$DEPLOY_USER
chmod 440 /etc/sudoers.d/90-$DEPLOY_USER

echo "==> [4/7] Firewall (ufw): deny incoming, allow SSH/HTTP/HTTPS"
ufw --force reset >/dev/null
ufw default deny incoming
ufw default allow outgoing
ufw limit 22/tcp comment 'SSH (rate limited)'
ufw allow 80/tcp comment 'HTTP'
ufw allow 443/tcp comment 'HTTPS'
ufw --force enable
ufw status verbose

echo "==> [5/7] SSH hardening"
install -d -m 755 /etc/ssh/sshd_config.d
# Name it 00-* so it wins over cloud-init's 50-cloud-init.conf (sshd keeps the first value).
cat > /etc/ssh/sshd_config.d/00-hardening.conf <<'EOF'
# Key-only SSH. Root may log in with a key only.
PermitRootLogin prohibit-password
PasswordAuthentication no
KbdInteractiveAuthentication no
ChallengeResponseAuthentication no
PubkeyAuthentication yes
AuthenticationMethods publickey
PermitEmptyPasswords no
X11Forwarding no
MaxAuthTries 3
ClientAliveInterval 300
ClientAliveCountMax 2
EOF
sshd -t
systemctl reload ssh || systemctl reload sshd

echo "==> [6/7] Brute-force protection (fail2ban)"
cat > /etc/fail2ban/jail.d/sshd.local <<'EOF'
[sshd]
enabled = true
backend = systemd
maxretry = 4
bantime = 1h
findtime = 10m
EOF
systemctl enable --now fail2ban
systemctl restart fail2ban

echo "==> [7/7] Automatic security updates + Docker log limits"
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
APT::Periodic::AutocleanInterval "7";
EOF
cat > /etc/docker/daemon.json <<'EOF'
{
  "log-driver": "json-file",
  "log-opts": { "max-size": "10m", "max-file": "3" },
  "live-restore": true
}
EOF
systemctl restart docker

echo "==> Done. Summary:"
echo "  Debian : $(. /etc/os-release && echo "$PRETTY_NAME")"
echo "  Docker : $(docker --version)"
echo "  User   : $DEPLOY_USER (sudo + docker groups, key-only login)"
echo "  SSH    : root=key-only, passwords disabled"
echo "  ufw    : $(ufw status | head -n1)"
echo "  fail2ban: $(systemctl is-active fail2ban)"
