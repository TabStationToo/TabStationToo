// SPDX-FileCopyrightText: 2002-2026 PCSX2 Dev Team
// SPDX-License-Identifier: GPL-3.0+

#pragma once
#include "common/Threading.h"
#include "Vif.h"
#include "Vif_Dma.h"
#include "VUmicro.h"

#include <thread>

#define MTVU_LOG(...) do{} while(0)
//#define MTVU_LOG DevCon.WriteLn

// Notes:
// - This class should only be accessed from the EE thread...
// - buffer_size must be power of 2
// - ring-buffer has no complete pending packets when read_pos==write_pos
class VU_Thread final {
	static const s32 buffer_size = (_1mb * 16) / sizeof(s32);

	u32 buffer[buffer_size];
	// Note: keep atomic on separate cache line to avoid CPU conflict
	alignas(__cachelinesize) std::atomic<int> m_ato_read_pos; // Only modified by VU thread
	alignas(__cachelinesize) std::atomic<int> m_ato_write_pos;    // Only modified by EE thread
	alignas(__cachelinesize) int  m_read_pos; // temporary read pos (local to the VU thread)
#ifdef ARCH_WASM
	// Not on m_read_pos's line: the VU thread writes that one at every Read(), the EE thread this one at every
	// Write() and semaEvent at every KickStart(). (Would help desktop builds too; untested there.)
	alignas(__cachelinesize)
#endif
	int  m_write_pos; // temporary write pos (local to the EE thread)
#ifdef ARCH_WASM
	// The EE thread hands its packets over in batches (see Publish()).
	int  m_published_pos; // what m_ato_write_pos holds
	int  m_seen_read_pos; // m_ato_read_pos when this thread last had to look
	u64  m_batch_cycle; // the EE's cycle at the first packet since the last Publish()
	bool m_batch; // there are packets that the VU thread or MTGS does not know of yet
#endif
	Threading::WorkSema semaEvent;
	std::atomic_bool m_shutdown_flag{false};

	Threading::Thread m_thread;

public:
	alignas(16)  vifStruct        vif;
	alignas(16)  VIFregisters     vifRegs;
	Threading::UserspaceSemaphore semaXGkick;
	std::atomic<unsigned int> vuCycles[4]; // Used for VU cycle stealing hack
	u32 vuCycleIdx;  // Used for VU cycle stealing hack
	u32 vuFBRST;

	enum InterruptFlag {
		InterruptFlagFinish = 1 << 0,
		InterruptFlagSignal = 1 << 1,
		InterruptFlagLabel  = 1 << 2,
		InterruptFlagVUEBit = 1 << 3,
		InterruptFlagVUTBit = 1 << 4,
	};

#ifdef ARCH_WASM
	// Not on the line of vuCycles, vuCycleIdx and vuFBRST, which the VU thread writes for every program: the EE
	// thread reads this at every event test (Get_MTVUChanges()).
	alignas(__cachelinesize)
#endif
	std::atomic<u32> mtvuInterrupts; // Used for GS Signal, Finish etc, plus VU End/T-Bit
	std::atomic<u64> gsLabel; // Used for GS Label command
	std::atomic<u64> gsSignal; // Used for GS Signal command

	VU_Thread();
	~VU_Thread();

	__fi const Threading::ThreadHandle& GetThreadHandle() const { return m_thread; }

	/// Returns true if the VU thread has been started.
	__fi bool IsOpen() const { return m_thread.Joinable(); }

	/// Ensures the VU thread is started.
	void Open();

	/// Shuts down the VU thread if it is currently running.
	void Close();

	void Reset();

	// Get MTVU to start processing its packets if it isn't already
	void KickStart();

	// Used for assertions...
	bool IsDone();

	// Waits till MTVU is done processing
	void WaitVU();

#ifdef ARCH_WASM
	// EE thread: shows the packets written so far to the VU thread, and the MTVUGSPackets to MTGS, and kicks the VU
	// thread. Each packet used to be shown at once: a game that sends thousands of small ones a frame then waited for
	// the other threads' cache lines several times per packet. Whatever waits for either thread calls this first.
	void Publish();
	// Notes that MTGS has packets of this batch.
	void StartBatch();
#endif

	void Get_MTVUChanges();

	void ExecuteVU(u32 vu_addr, u32 vif_top, u32 vif_itop, u32 fbrst);

	void VifUnpack(vifStruct& _vif, VIFregisters& _vifRegs, const u8* data, u32 size);

	// Writes to VU's Micro Memory (size in bytes)
	void WriteMicroMem(u32 vu_micro_addr, const void* data, u32 size);

	// Writes to VU's Data Memory (size in bytes)
	void WriteDataMem(u32 vu_data_addr, const void* data, u32 size);

	void WriteVIRegs(REG_VI* viRegs);

	void WriteVFRegs(VECTOR* vfRegs);

	void WriteCol(vifStruct& _vif);

	void WriteRow(vifStruct& _vif);

private:
	void ExecuteRingBuffer();

	void WaitOnSize(s32 size);
	void ReserveSpace(s32 size);

	s32 GetReadPos();
	s32 GetWritePos();

	u32* GetWritePtr();

	void CommitWritePos();
	void CommitReadPos();

	u32 Read();
	void Read(void* dest, u32 size);
	void ReadRegs(VIFregisters* dest);

	void Write(u32 val);
	void Write(const void* src, u32 size);
	void WriteRegs(VIFregisters* src);

	u32 Get_vuCycles();
};

extern VU_Thread vu1Thread;

#ifdef ARCH_WASM
// Keep up (opt-in, per game): while the emulator is behind real time, each VU1 program takes its cycles from the EE, as on
// a PS2 whose VIF waits for VU1. A game that skips pictures when it is out of time then skips one, and the time that
// saves catches up, instead of everything running slower. Set by VMManager's limiter, on the EE thread.
namespace KeepUp
{
	extern std::atomic<bool> g_enabled; // any thread
	extern bool g_behind;
	extern u32 g_vsyncs; // that ran behind
} // namespace KeepUp
#endif
