FROM node:24-bookworm

RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        dbus \
		iproute2 \
		nftables \
		openssl \
        python3 \
        sqlite3 \
        systemd \
        systemd-sysv \
		systemd-resolved \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
