const fs = require('fs');
const path = require('path');

const DB_PATH = path.join(__dirname, '../database.sqlite');
const BACKUP_DIR = path.join(__dirname, '../backups');

function performBackup() {
    try {
        if (!fs.existsSync(BACKUP_DIR)) {
            fs.mkdirSync(BACKUP_DIR, { recursive: true });
        }
        
        if (!fs.existsSync(DB_PATH)) {
            console.log('⚠️ [BACKUP] No database found to backup yet.');
            return;
        }

        const dateStr = new Date().toISOString().replace(/:/g, '-').split('.')[0]; 
        const backupPath = path.join(BACKUP_DIR, `db_backup_${dateStr}.sqlite`);
        
        // Copy the file
        fs.copyFileSync(DB_PATH, backupPath);
        console.log(`💾 [BACKUP] Database safely backed up to: db_backup_${dateStr}.sqlite`);

        // Cleanup backups older than 30 days to save disk space
        const files = fs.readdirSync(BACKUP_DIR);
        const now = Date.now();
        
        files.forEach(file => {
            if (file.endsWith('.sqlite')) {
                const filePath = path.join(BACKUP_DIR, file);
                const stat = fs.statSync(filePath);
                const daysOld = (now - stat.mtimeMs) / (1000 * 60 * 60 * 24);
                
                if (daysOld > 30) {
                    fs.unlinkSync(filePath);
                    console.log(`🗑️ [BACKUP] Deleted old backup: ${file}`);
                }
            }
        });
    } catch (err) {
        console.error('❌ [BACKUP] Failed to create backup:', err);
    }
}

// Perform a backup immediately on server start
performBackup();

// Then perform a backup every 12 hours automatically
setInterval(performBackup, 12 * 60 * 60 * 1000);

module.exports = { performBackup };
