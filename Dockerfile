# syntax=docker/dockerfile:1
# OpnForm (github.com/OpnForm/OpnForm, AGPL-3.0) as one Cloudflare Container: the Laravel API (php-fpm), its queue
# worker and scheduler, the Nuxt app, nginx in front of both, a local Redis and a small SMTP relay. The app is
# OpnForm's source at a pinned commit with patches/*.patch on top (our changes; README "Our changes").
FROM alpine/git:2.49.1 AS src
# By commit, so nothing moves under us.
RUN git init -q /repo && cd /repo && git remote add origin https://github.com/OpnForm/OpnForm \
 && git fetch -q --depth 1 origin aecd4cc8d7dce6d41d354fb8438da4f6fbd0b81a && git checkout -q FETCH_HEAD
COPY patches /patches
RUN cd /repo && git apply /patches/*.patch

# The API's PHP packages (as OpnForm's own docker/Dockerfile.api)
FROM php:8.3.37-cli AS api
RUN apt-get update && apt-get install -y --no-install-recommends libzip-dev libpng-dev unzip git \
 && docker-php-ext-install -j$(nproc) bcmath gd zip pcntl \
 && curl -sS https://getcomposer.org/installer | php -- --install-dir=/usr/local/bin --filename=composer
WORKDIR /app
COPY --from=src /repo/api/composer.json /repo/api/composer.lock ./
RUN --mount=type=cache,target=/tmp/composer-cache COMPOSER_CACHE_DIR=/tmp/composer-cache \
    composer install --no-scripts --no-autoloader --no-interaction && composer run-script pre-autoload-dump --no-interaction
COPY --from=src /repo/api/ .
RUN composer dump-autoload --optimize --no-interaction

# The Nuxt app (as OpnForm's own docker/Dockerfile.client)
FROM node:24.22.1-alpine AS client
RUN apk add --no-cache git python3 make g++
WORKDIR /app
COPY --from=src /repo/client/package.json /repo/client/package-lock.json ./
COPY --from=src /repo/client/scripts/patch-node-pre-gyp.mjs ./scripts/
RUN --mount=type=cache,target=/root/.npm npm ci
COPY --from=src /repo/client/ ./
ENV NODE_OPTIONS=--max-old-space-size=6144 NODE_ENV=production GENERATE_SOURCEMAP=false NUXT_TELEMETRY_DISABLED=1
RUN --mount=type=tmpfs,target=/tmp NUXT_BUILD_CONCURRENCY=1 npm run build

FROM php:8.3.37-fpm-alpine
RUN apk add --no-cache libzip libpng libpq postgresql-client procps unzip bash icu-libs nginx redis libstdc++ libgcc \
 && apk add --no-cache --virtual .build-deps $PHPIZE_DEPS libzip-dev libpng-dev postgresql-dev oniguruma-dev icu-dev \
 && docker-php-ext-configure pgsql && docker-php-ext-configure gd \
 && docker-php-ext-install -j$(nproc) pdo zip gd pgsql pdo_pgsql bcmath pcntl opcache \
 && pecl install redis && docker-php-ext-enable redis && apk del .build-deps
COPY --from=node:24.22.1-alpine /usr/local/bin/node /usr/local/bin/node
WORKDIR /usr/share/nginx/html
COPY --from=src /repo/api/php/conf.d/ /usr/local/etc/php/conf.d/
COPY --from=api /app/ ./
COPY --from=client /app/.output/ /opt/client/
COPY container/nginx.conf /etc/nginx/http.d/default.conf
COPY container/start.sh container/smtp-relay.mjs /opt/forms/
RUN chmod +x /opt/forms/start.sh && rm -f /etc/nginx/http.d/default.conf.apk-new \
 && mkdir -p storage/framework/sessions storage/framework/views storage/framework/cache/data storage/logs storage/app/public bootstrap/cache \
 && chown -R www-data:www-data storage bootstrap/cache
EXPOSE 8080
# php's image sets PHPIZE_DEPS with tabs in it (only for building extensions): a plain value for Cloudflare's runtime.
ENV PHPIZE_DEPS=none
# php-fpm's image stops with SIGQUIT; the whole app stops with TERM (start.sh).
STOPSIGNAL SIGTERM
ENTRYPOINT ["/opt/forms/start.sh"]
