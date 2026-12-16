export const channels = new Map();
export function subscribed(name) {
    const channel = channels.get(name);
    if (channel?.hasSubscribers) return channel;
}
