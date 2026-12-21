const messages = ["Good night! Sleep well and sweet dreams 🌙✨ Rest well tonight — tomorrow is never promised🥲"
];

async function goodnightCommand(sock, chatId, message) {
    try {
        const goodnightMessage = messages[Math.floor(Math.random() * messages.length)];
        await sock.sendMessage(chatId, { text: goodnightMessage }, { quoted: message });
    } catch (error) {
        console.error('Error in goodnight command:', error);
        await sock.sendMessage(chatId, { text: '❌ Failed to send goodnight message.' }, { quoted: message });
    }
}

module.exports = { goodnightCommand };