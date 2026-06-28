# Dockerfile — sandbox-base image
# ===================================
# Build:  docker build -t sandbox-base .
# This is the image every user session runs in.

FROM ubuntu:22.04

# Prevent interactive prompts during apt install
ENV DEBIAN_FRONTEND=noninteractive

# ─── Install security tools + common utilities ────────────────────────────────
RUN apt-get update && apt-get install -y --no-install-recommends \
    # Shells & basics
    bash curl wget git vim nano \
    # Networking & security tools
    nmap netcat-openbsd iputils-ping traceroute \
    dnsutils net-tools whois \
    # Development tools
    python3 python3-pip nodejs npm gcc make \
    # System utilities
    htop tree less file unzip \
    && rm -rf /var/lib/apt/lists/*

# ─── Install popular Python security libs ────────────────────────────────────
RUN pip3 install --no-cache-dir requests scapy

# ─── Create a non-root sandbox user ──────────────────────────────────────────
RUN useradd -ms /bin/bash sandbox

# ─── Welcome message shown on session start ───────────────────────────────────
RUN echo '\n\
\033[1;32m╔══════════════════════════════════════════╗\033[0m\n\
\033[1;32m║   iamakshay.com — Linux Sandbox          ║\033[0m\n\
\033[1;32m╚══════════════════════════════════════════╝\033[0m\n\
\033[0;33mWelcome! You have a full Bash shell.\033[0m\n\
\033[0;33mTry: nmap -sV scanme.nmap.org\033[0m\n\
\033[0;31mNote: Session resets after 15 minutes.\033[0m\n\
' >> /etc/bash.bashrc

# ─── Switch to sandbox user ───────────────────────────────────────────────────
USER sandbox
WORKDIR /home/sandbox

CMD ["/bin/bash"]
