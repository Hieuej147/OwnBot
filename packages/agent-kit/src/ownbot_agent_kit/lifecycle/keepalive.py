import asyncio
from collections.abc import AsyncGenerator, Awaitable, Callable
from contextlib import aclosing

Wait = Callable[[float], Awaitable[None]]


async def with_keepalive(
    events: AsyncGenerator[str, None], interval: float, wait: Wait = asyncio.sleep,
) -> AsyncGenerator[str, None]:
    frames: asyncio.Queue[str | None] = asyncio.Queue()
    advance = asyncio.Event()

    async def produce() -> None:
        # Keep the source in one task so its context and cleanup survive heartbeat timeouts.
        try:
            async with aclosing(events):
                async for frame in events:
                    frames.put_nowait(frame)
                    await advance.wait()
                    advance.clear()
        finally:
            frames.put_nowait(None)

    async def tick() -> None:
        await wait(interval)

    producer = asyncio.create_task(produce())
    frame_task = asyncio.create_task(frames.get())
    try:
        while True:
            timer = asyncio.create_task(tick())
            try:
                done, _ = await asyncio.wait({frame_task, timer}, return_when=asyncio.FIRST_COMPLETED)
                if frame_task not in done:
                    timer.result()
                    yield ": keepalive\n\n"
                    continue
            finally:
                timer.cancel()
                await asyncio.gather(timer, return_exceptions=True)

            frame = frame_task.result()
            if frame is None:
                await producer
                return
            yield frame
            frame_task = asyncio.create_task(frames.get())
            advance.set()
    finally:
        frame_task.cancel()
        producer.cancel()
        await asyncio.gather(frame_task, producer, return_exceptions=True)
