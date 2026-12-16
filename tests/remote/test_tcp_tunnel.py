"""远端常驻 daemon 双向 TCP 隧道测试。"""

from __future__ import annotations

import asyncio
import base64
import socket

from lumi.remote.daemon import Client
from lumi.remote.protocol import encode_frame, read_frame


async def test_daemon_tcp_tunnel_roundtrip_and_non_loopback_rejection(tmp_path):
    async def echo_handler(reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        while data := await reader.read(4096):
            writer.write(b"PONG:" + data)
            await writer.drain()
        writer.close()
        await writer.wait_closed()

    target = await asyncio.start_server(echo_handler, "127.0.0.1", 0)
    target_port = target.sockets[0].getsockname()[1]

    client_sock, server_sock = socket.socketpair()
    reader, writer = await asyncio.open_connection(sock=client_sock)
    srv_reader, srv_writer = await asyncio.open_connection(sock=server_sock)
    client_task = asyncio.create_task(Client(tmp_path, srv_reader, srv_writer).run())

    try:
        hello = await read_frame(reader)
        assert hello["type"] == "hello"

        writer.write(
            encode_frame(
                {
                    "id": 1,
                    "op": "tcp_open",
                    "stream": "bad",
                    "host": "10.0.0.1",
                    "port": target_port,
                }
            )
        )
        await writer.drain()
        denied = await read_frame(reader)
        assert denied["id"] == 1 and "error" in denied

        writer.write(
            encode_frame(
                {"id": 2, "op": "tcp_open", "stream": "s1", "port": target_port}
            )
        )
        await writer.drain()
        opened = await read_frame(reader)
        assert opened == {"id": 2, "result": {"stream": "s1"}}

        payload = base64.b64encode(b"hello-remote-port").decode("ascii")
        writer.write(encode_frame({"op": "tcp_data", "stream": "s1", "data": payload}))
        writer.write(encode_frame({"op": "tcp_eof", "stream": "s1"}))
        await writer.drain()

        received = bytearray()
        while True:
            frame = await read_frame(reader)
            if frame.get("type") == "tcp_data" and frame.get("stream") == "s1":
                received.extend(base64.b64decode(frame["data"]))
            elif frame.get("type") == "tcp_eof" and frame.get("stream") == "s1":
                break

        assert bytes(received) == b"PONG:hello-remote-port"
    finally:
        writer.close()
        await writer.wait_closed()
        await asyncio.wait_for(client_task, timeout=3.0)
        target.close()
        await target.wait_closed()
