FROM node:20-alpine
RUN apk add --no-cache attr
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY server.js ./
COPY public ./public
COPY templates ./templates
ENV PORT=3000 DATA_DIR=/var/wopi_local_storage NODE_ENV=production
VOLUME /var/wopi_local_storage
EXPOSE 3000
CMD ["node", "server.js"]
