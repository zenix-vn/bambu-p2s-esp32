FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json* ./
RUN apk add --no-cache ffmpeg && npm install --omit=dev && npm cache clean --force
COPY . .
ENV PORT=8460 DATA_DIR=/data
VOLUME /data
EXPOSE 8460
USER node
CMD ["node", "server.js"]
