#!/bin/sh
# Boots the whole app in one container. The Worker passes the settings as env vars (src/index.ts).
# Never exits on a failed step: nginx always comes up, and the boot log (/tmp/boot.log) says what went wrong. The Worker
# serves it at /_boot.log only to a request carrying HQ_SESSION_SECRET.
exec 3>&1; exec >>/tmp/boot.log 2>&1; tail -F /tmp/boot.log >&3 &
step() { echo "[start] $(date -u +%T) $*"; }
step "boot"
# mail.internal never reaches the internet: the Worker answers it (outboundByHost). Any address works.
(printf '203.0.113.1 mail.internal\n' >> /etc/hosts) 2>/dev/null || step "/etc/hosts is read-only"

cat > /usr/local/etc/php/conf.d/99-moves.ini <<INI
memory_limit = 1G
max_execution_time = 300
upload_max_filesize = 100M
post_max_size = 105M
INI

redis-server --save '' --appendonly no --bind 127.0.0.1 --daemonize yes || step "redis failed"
node /opt/forms/smtp-relay.mjs &

cd /usr/share/nginx/html
mkdir -p storage/app/public storage/framework/cache/data storage/framework/sessions storage/framework/views storage/logs
php artisan storage:link >/dev/null 2>&1 || true
step "migrate"
for i in 1 2 3 4 5; do php artisan migrate --force && break; step "migrate failed ($i), retrying"; sleep 5; done
[ -f storage/oauth-private.key ] || php artisan passport:keys --force >/dev/null || step "passport keys failed"
php artisan optimize:clear >/dev/null; php artisan optimize >/dev/null || step "optimize failed"
chown -R www-data:www-data storage bootstrap/cache

php-fpm -D || step "php-fpm failed"
# Background jobs (integrations, emails, view stats) and the scheduler; restarted if they ever stop.
(while true; do php artisan queue:work --queue=default,form-view-country --sleep=3 --tries=3 --max-time=3600; sleep 2; done) &
(while true; do php artisan schedule:work; sleep 2; done) &
(cd /opt/client && while true; do PORT=3000 HOST=127.0.0.1 node server/index.mjs; step "nuxt exited"; sleep 2; done) &
step "nginx"
exec nginx -g 'daemon off;'
