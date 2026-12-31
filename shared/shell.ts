/** 用于让用户粘贴到终端的命令：路径中可能有空格与引号。 */
export const shellQuote = (text: string): string => (/^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`);
