#!/bin/sh
# Boots the whole app in one container. The Worker passes the settings as env vars (src/index.ts).
set -e
# mail.internal never reaches the internet: the Worker answers it (outboundByHost). Any address works.
(printf '203.0.113.1 mail.internal\n' >> /etc/hosts) 2>/dev/null || echo "[start] /etc/hosts is read-only"

cat > /usr/local/etc/php/conf.d/99-moves.ini <<INI
memory_limit = 1G
max_execution_time = 300
upload_max_filesize = 100M
post_max_size = 105M
INI

redis-server --save '' --appendonly no --bind 127.0.0.1 --daemonize yes
node /opt/forms/smtp-relay.mjs &

cd /usr/share/nginx/html
mkdir -p storage/app/public storage/framework/cache/data storage/framework/sessions storage/framework/views storage/logs
php artisan storage:link >/dev/null 2>&1 || true
php artisan migrate --force                       # idempotent
[ -f storage/oauth-private.key ] || php artisan passport:keys --force >/dev/null
php artisan optimize:clear >/dev/null && php artisan optimize >/dev/null
chown -R www-data:www-data storage bootstrap/cache

php-fpm -D
# Background jobs (integrations, emails, view stats) and the scheduler; restarted if they ever stop.
(while true; do php artisan queue:work --queue=default,form-view-country --sleep=3 --tries=3 --max-time=3600; sleep 2; done) &
(while true; do php artisan schedule:work; sleep 2; done) &
(cd /opt/client && while true; do PORT=3000 HOST=127.0.0.1 node server/index.mjs; sleep 2; done) &
exec nginx -g 'daemon off;'
