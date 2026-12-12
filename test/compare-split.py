import sys

from edge_tts.communicate import split_text_by_byte_length

data = sys.stdin.buffer.read()
chunks = list(split_text_by_byte_length(data, 4096))
sys.stdout.buffer.write(b"\x00".join(chunks))
