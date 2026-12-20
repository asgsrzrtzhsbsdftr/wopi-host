FROM node:20-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY server.js ./
COPY public ./public
COPY recyclebin /var/wopi_local_storage/recyclebin
ENV PORT=3000 DATA_DIR=/var/wopi_local_storage
VOLUME /var/wopi_local_storage
EXPOSE 3000
CMD ["node", "server.js"]